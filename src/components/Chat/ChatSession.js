import "amazon-connect-chatjs";
import {CONTACT_STATUS} from "../../constants/global";
import {modelUtils} from "./datamodel/Utils";
import {ContentType, PARTICIPANT_MESSAGE, Direction, Status, ATTACHMENT_MESSAGE, AttachmentErrorType, PARTICIPANT_TYPES, InteractiveMessageType, MAX_ATTACHMENT_REUPLOAD_ATTEMPTS, AttachmentStatus} from "./datamodel/Model";
import {getTimeFromTimeStamp, flattenFeedbackQuickReplyResponse} from "../../utils/helper";
import Eventbus from './eventbus';
import isJson from "is-json";
import {updateContactAttributes} from "./AuthAttributesSync";

const SYSTEM_EVENTS = Object.values(ContentType.EVENT_CONTENT_TYPE);
const DEFAULT_PREFIX = "Amazon-Connect-ChatInterface-ChatSession";

// ─── Guest -> authenticated mid-chat: contact-attribute sync ───
// The contact flow/bot decides WHEN it's worth checking whether the guest
// has since logged in - never this widget's own timing/config. It signals
// that by appending this exact marker to an otherwise-normal text message,
// e.g. "Once you're logged in, we can pick up where we left off.
// _start_auth_polling". Seeing it is what starts polling
// window.ElcAmazonConnect.getCustomerContext() (see _checkForAuthPollingTrigger/
// _startAuthPolling below) - never on widget-open, never via a brand config
// flag. The marker itself is stripped from the message before it ever
// reaches the transcript (see _checkForAuthPollingTrigger) - it's purely an
// internal signal between the contact flow and this widget, the customer
// must never see it.
const AUTH_POLLING_TRIGGER_KEY = "_start_auth_polling";
const AUTH_POLLING_INTERVAL_MS = 30 * 1000;
// Hard cap on how long polling runs before giving up - see
// AUTH_POLLING_TIMEOUT_SILENT_MESSAGE below. Checked on a poll tick (not a
// separate timer), so the actual give-up point is up to one
// AUTH_POLLING_INTERVAL_MS late - acceptable given the 10-minute scale.
const AUTH_POLLING_MAX_DURATION_MS = 10 * 60 * 1000;
// Sent to the bot once login is detected (see _sendSilentMessageToBot) -
// never shown in the customer's own transcript, purely so the bot/VA knows
// to continue the flow as an authenticated customer.
const AUTH_POLLING_SILENT_MESSAGE = "Customer has logged in";
// Sent to the bot if AUTH_POLLING_MAX_DURATION_MS elapses with the customer
// still not authenticated - lets the flow move on (e.g. stop waiting, show
// a fallback) instead of leaving the customer in limbo indefinitely.
const AUTH_POLLING_TIMEOUT_SILENT_MESSAGE = "Customer has not logged in";
// _authPollingStartedAt/_authPollingTimer are plain in-memory fields - a
// full page navigation (e.g. the customer leaves for a separate login page
// and comes back) destroys this ChatSession instance entirely, which would
// otherwise silently abandon an in-progress 10-minute window. Persisting
// the start time lets _resumePersistedAuthPolling continue counting from
// the original start (never restarting it) once the widget reloads.
const AUTH_POLLING_STORAGE_PREFIX = "ac_auth_polling_started_at_";

// ─── Login-prompt nudge: "are you still there?" before the login ask ───
// Before actually asking the customer to log in, the flow shows a guest/
// login choice message and appends this marker to signal: give the
// customer AUTH_PROMPT_TIMER_MS to respond on their own (type, click a
// quick reply, send an attachment - see addOutgoingMessage/
// addOutgoingAttachment's _clearAuthPromptTimer() calls) before nudging
// them. If nothing arrives in time, AUTH_PROMPT_TIMEOUT_SILENT_MESSAGE is
// sent silently so the flow can respond with its own next message (which
// is expected to carry AUTH_POLLING_TRIGGER_KEY, handing off into the
// polling flow above - no extra glue needed for that step).
const AUTH_PROMPT_TIMER_TRIGGER_KEY = "start_15s_timer";
const AUTH_PROMPT_TIMER_MS = 15 * 1000;
// The bot/contact flow has been observed to send the same login-prompt
// message twice in quick succession (~1-1.5s apart, each its own distinct
// item carrying the trigger marker). Without this, each duplicate re-arms
// a fresh 15s window (see _startAuthPromptTimer's own comment on why that's
// otherwise correct), so back-to-back duplicates keep resetting the clock
// and the real nudge can end up delayed indefinitely or fired more than
// once. Any retrigger within this window of the previous one is treated as
// a duplicate of the same prompt and ignored, letting the original timer
// run to completion.
const AUTH_PROMPT_TRIGGER_DEBOUNCE_MS = 3 * 1000;
const AUTH_PROMPT_TIMEOUT_SILENT_MESSAGE = "15s_timeout";

// ─── Agentic CX inactivity timer ───
// The Agentic CX node has no built-in timer, so the flow appends this marker
// to a message to signal: give the customer INACTIVITY_TIMER_MS to respond
// before sending INACTIVITY_TIMER_SILENT_MESSAGE silently so the flow can
// continue. The marker is stripped before the message reaches the transcript.
const INACTIVITY_TIMER_TRIGGER_KEY = "start_90_seconds_timer";
const INACTIVITY_TIMER_MS = 90 * 1000; // TODO: change back to 90 * 1000 before shipping
const INACTIVITY_TIMER_SILENT_MESSAGE = "Customer Did Not Respond For 90 Seconds";

// ─── Global inactivity timer (all messages except EnableFileUpload / SimpleEscalation / FeedbackChat) ───
// Stage 1: wait GLOBAL_REPROMPT_DELAY_MS (90s) → re-prompt locally (no "Sorry" text).
// Stage 2: wait GLOBAL_FOLLOWUP_DELAY_MS (30s) → send NUC05_TIMEOUT_SILENT_MESSAGE silently
// to the bot so the ACXD flow can route into the NUC05 Follow Up Flow. No client-side disconnect.
const GLOBAL_REPROMPT_DELAY_MS = 90 * 1000;
const GLOBAL_FOLLOWUP_DELAY_MS = 30 * 1000;

// ─── NUC04 inactivity timer (SimpleEscalation modality) ───
// Triggered when a SimpleEscalation modality arrives (see _handleIncomingData).
// Stage 1: wait NUC04_REPROMPT_DELAY_MS (90s) → re-prompt the message locally.
// Stage 2: wait NUC04_FOLLOWUP_DELAY_MS (30s) → show goodbye notice + end chat.
const NUC04_REPROMPT_DELAY_MS = 90 * 1000;
const NUC04_FOLLOWUP_DELAY_MS = 30 * 1000;

// ─── NUC05 follow-up timer (FeedbackChat modality) ───
// Triggered when a FeedbackChat modality arrives (see _handleIncomingData).
// Stage 1: wait NUC05_REPROMPT_DELAY_MS (90s) → show "Sorry" notice + re-prompt.
// Stage 2: wait NUC05_FOLLOWUP_DELAY_MS (30s) → show goodbye notice + end chat.
const NUC05_REPROMPT_DELAY_MS = 90 * 1000;
const NUC05_FOLLOWUP_DELAY_MS = 30 * 1000;
const NUC05_TIMEOUT_SILENT_MESSAGE = "timeout_trigger_nuc05_flow";

// ─── NUC05 hand-off after repeated blocked uploads ───
// Once the customer's initial image upload AND all
// MAX_ATTACHMENT_REUPLOAD_ATTEMPTS re-uploads come back REJECTED (see
// modelUtils.getAttachmentRejectionState), this is sent silently so the
// flow exits the current use case into the NUC05 Follow Up Flow - the same
// control text the NUC05 timeout above uses, so the flow needs no new
// branch. See _checkForAttachmentRejectionLimit.
const NUC05_ATTACHMENT_REJECTION_SILENT_MESSAGE = NUC05_TIMEOUT_SILENT_MESSAGE;

// ─── Per-batch image upload status ───
// Sent silently once every attachment in a single send batch has been
// moderated. "Image uploaded" if at least one was APPROVED; "Image not
// uploaded" if all were REJECTED. Never shown in the widget (see
// KNOWN_SILENT_MESSAGE_TEXTS). See _checkAndSendImageUploadStatus.
const IMAGE_UPLOAD_SUCCESS_SILENT_MESSAGE = "Image uploaded";
const IMAGE_UPLOAD_FAILED_SILENT_MESSAGE = "Image not uploaded";

// ─── Image-upload wait (EnableFileUpload step) ───
// While the latest incoming message is an EnableFileUpload prompt (see
// modelUtils.isEnableFileUploadIconMessage), the customer needs longer to
// find/take a photo, so the INACTIVITY_TIMER_MS rule and the NUC05 90s/30s
// rule above are paused and this one runs instead: wait
// UPLOAD_REPROMPT_DELAY_MS for a reply, then re-show the same prompt
// locally, then wait UPLOAD_FOLLOWUP_DELAY_MS more before sending
// NUC05_TIMEOUT_SILENT_MESSAGE. Any later non-EnableFileUpload incoming
// message cancels this and the normal rules apply again; any customer
// send cancels it like the other timers. See _startUploadWaitTimer.
const UPLOAD_REPROMPT_DELAY_MS = 5 * 60 * 1000;
const UPLOAD_FOLLOWUP_DELAY_MS = 30 * 1000;

// Every exact text _sendSilentMessageToBot can send on this widget's own
// behalf - see _isKnownSilentMessage below, used to recognize and hide
// these (live or from transcript history), regardless of which open tab
// actually sent one.
const KNOWN_SILENT_MESSAGE_TEXTS = [
  AUTH_POLLING_SILENT_MESSAGE,
  AUTH_POLLING_TIMEOUT_SILENT_MESSAGE,
  AUTH_PROMPT_TIMEOUT_SILENT_MESSAGE,
  INACTIVITY_TIMER_SILENT_MESSAGE,
  NUC05_TIMEOUT_SILENT_MESSAGE,
  NUC05_ATTACHMENT_REJECTION_SILENT_MESSAGE,
  IMAGE_UPLOAD_SUCCESS_SILENT_MESSAGE,
  IMAGE_UPLOAD_FAILED_SILENT_MESSAGE,
];

// Cross-tab de-duplication for _sendSilentMessageToBot. Every open tab
// independently resumes the same session and reacts to the same incoming
// trigger (see _sendSilentMessageToBot's own comment), so without this,
// EVERY open tab actually sends its own copy of the control text to the
// bot - and the bot replies to each one individually, so the customer
// sees the bot's real reply duplicated once per open tab (this is
// separate from _isKnownSilentMessage, which only hides the control text
// itself, not the bot's visible reply to it). See
// _claimSilentMessageSendLock below for how the lock itself works.
const SILENT_MESSAGE_LOCK_PREFIX = "ac_silent_send_lock_";
// How long a claim is left to "settle" before the claiming tab checks
// whether it actually won, and only then sends. Every open tab's timer/
// poll fires off the same shared trigger, so in practice they land within
// a few ms of each other - this just needs to comfortably cover that
// window, not network latency.
const SILENT_MESSAGE_LOCK_SETTLE_MS = 300;

var CurrentChatSessionInstance = {};
export function getCurrentChatSessionInstance () {
  return CurrentChatSessionInstance;
}

export function setCurrentChatSessionInstance (chatSession) {
  CurrentChatSessionInstance = chatSession;
}
// Low-level abstraction on top of Chat.JS
class ChatJSClient {
  session = null;

  constructor(chatDetails, region, stage) {
    // Creating a chatSession object with Chat.JS
    // Other operations (connecting, sending message, ...) are then done by interacting
    // with the chatSession object (this.session)
    this.session = connect.ChatSession.create({
      chatDetails: chatDetails.startChatResult,
      type: "CUSTOMER",
      options: {region: region},
    });
  }

  connect() {
    // Intiate the websocket connection. After the connection is established, the customer's chat request
    // will be routed to an agent who can then accept the request.
    return this.session.connect();
  }

  disconnect() {
    return this.session.disconnectParticipant();
  }

  onParticipantReturned(handler) {
    return this.session.onParticipantReturned(handler);
  }

  onAutoDisconnection(handler) {
    return this.session.onAutoDisconnection(handler);
  }

  onParticipantIdle(handler) {
    return this.session.onParticipantIdle(handler);
  }
  
  onChatRehydrated(handler) {
    return this.session.onChatRehydrated(handler);
  }

  onAuthenticationInitiated(handler) {
    return this.session.onAuthenticationInitiated(handler);
  }

  onAuthenticationTimeout(handler) {
    return this.session.onAuthenticationTimeout(handler);
  }

  onAuthenticationFailed(handler) {
    return this.session.onAuthenticationFailed(handler);
  }

  onAuthenticationSuccessful(handler) {
    return this.session.onAuthenticationSuccessful(handler);
  }

  onAuthenticationCanceled(handler) {
    return this.session.onAuthenticationCanceled(handler);
  }

  onParticipantDisplayNameUpdated(handler) {
    return this.session.onParticipantDisplayNameUpdated(handler);
  }

  onTyping(handler) {
    return this.session.onTyping(handler);
  }

  onReadReceipt(handler) {
    return this.session.onReadReceipt(handler);
  }

  onDeliveredReceipt(handler) {
    return this.session.onDeliveredReceipt(handler);
  }

  onEnded(handler) {
    return this.session.onEnded(handler);
  }

  onMessage(handler) {
    return this.session.onMessage(handler);
  }

  onConnectionEstablished(handler) {
    return this.session.onConnectionEstablished(handler);
  }

  onConnectionBroken(handler) {
    return this.session.onConnectionBroken(handler);
  }

  getContactId() {
    return this.session.controller.contactId;
  }

  getParticipantId() {
    return this.session.getChatDetails().participantId;
  }

  getTranscript(args) {
    return this.session.getTranscript(args);
  }

  sendTypingEvent() {
    return this.session.sendEvent({
      contentType: ContentType.EVENT_CONTENT_TYPE.TYPING,
    });
  }

  sendReadReceipt(messageId, options = {}) {
    return this.session.sendEvent({
      contentType: ContentType.EVENT_CONTENT_TYPE.READ_RECEIPT,
      content: JSON.stringify({
        messageId: messageId,
        ...options,
      }),
    });
  }

  sendDeliveredReceipt(messageId, options = {}) {
    return this.session.sendEvent({
      contentType: ContentType.EVENT_CONTENT_TYPE.DELIVERED_RECEIPT,
      content: JSON.stringify({
        messageId: messageId,
        ...options,
      }),
    });
  }

  sendMessage(content) {
    // Right now we are assuming only text messages,
    // later we will have to add functionality for other types.
    return this.session.sendMessage({
      message: content.data,
      contentType: content.type,
    });
  }

  sendAttachment(attachment) {
    return this.session.sendAttachment({attachment});
  }

  downloadAttachment(attachmentId) {
    return this.session.downloadAttachment({attachmentId});
  }

  describeView(viewTokenObj) {
    return this.session.describeView(viewTokenObj);
  }

  getAuthenticationUrl(authenticationConfiguration) {
    return this.session.getAuthenticationUrl(authenticationConfiguration);
  }

  cancelParticipantAuthentication(sessionId) {
    return this.session.cancelParticipantAuthentication(sessionId);
  }
}

class ChatSession {
  transcript = [];
  typingParticipants = [];
  thisParticipant = null;
  client = null;
  contactId = null;
  contactStatus = CONTACT_STATUS.DISCONNECTED;
  nextToken = null;

  /**
   * Flag set when an outgoing message from the Customer is in flight.
   * Until the request completes, we will not render a Customer message over the websocket.
   *
   * @type {boolean}
   */
  isOutgoingMessageInFlight = false;

  // See AUTH_POLLING_TRIGGER_KEY above - null whenever no polling is
  // currently running (before the trigger message arrives, and again once
  // authentication is detected/the chat ends).
  _authPollingTimer = null;
  // Timestamp _startAuthPolling() began running - null whenever
  // _authPollingTimer is, used to measure AUTH_POLLING_MAX_DURATION_MS.
  _authPollingStartedAt = null;
  // See AUTH_PROMPT_TIMER_TRIGGER_KEY above - null whenever no prompt
  // nudge is currently pending.
  _authPromptTimer = null;
  // See AUTH_PROMPT_TRIGGER_DEBOUNCE_MS above - timestamp of the last
  // trigger that actually (re)armed _authPromptTimer; null once the window
  // it started has completed or been cleared for an unrelated reason.
  _lastAuthPromptTriggerAt = null;
  // True from the moment AUTH_PROMPT_TIMER_TRIGGER_KEY is first seen until
  // the customer is confirmed logged in or AUTH_POLLING_TIMEOUT_SILENT_MESSAGE
  // is sent (both conclude via _stopAuthPolling, which resets this) - the
  // bot is already waiting on its own up-to-10-minute login window during
  // that whole stretch, so the global 90s/30s re-prompt rule is suppressed
  // for it (see its branch in _handleIncomingData).
  _isAwaitingLogin = false;
  // See INACTIVITY_TIMER_TRIGGER_KEY above - null whenever no inactivity
  // countdown is currently running.
  _inactivityTimer = null;
  // See GLOBAL_REPROMPT_DELAY_MS above - stage 1 (90s) and stage 2 (30s)
  // timers for the global inactivity rule; each null whenever not running.
  _globalRepromptTimer = null;
  _globalFollowUpTimer = null;
  // See NUC04_REPROMPT_DELAY_MS above - stage 1 (90s) and stage 2 (30s)
  // timers for SimpleEscalation; each null whenever not currently running.
  _nuc04RepromptTimer = null;
  _nuc04FollowUpTimer = null;
  // See NUC05_REPROMPT_DELAY_MS above - stage 1 (90s) and stage 2 (30s)
  // timers for FeedbackChat; each null whenever not currently running.
  _nuc05RepromptTimer = null;
  _nuc05FollowUpTimer = null;
  // See UPLOAD_REPROMPT_DELAY_MS above - stage 1 (5min) and stage 2 (30s)
  // timers; each null whenever not currently running.
  _uploadRepromptTimer = null;
  _uploadFollowUpTimer = null;
  // Lockout attempt ids (see _checkForAttachmentRejectionLimit) already
  // handled by this instance - either sent, or seen in transcript history.
  _handledAttachmentLockoutIds = new Set();
  // Active per-batch image upload tracking (see _checkAndSendImageUploadStatus).
  // Reset to null after each batch completes.
  _imageUploadBatch = null;

  _eventHandlers = {
    "transcript-changed": [],
    "typing-participants-changed": [],
    "contact-status-changed": [],
    "incoming-message": [],
    "outgoing-message": [],
    "chat-disconnected": [],
    "chat-closed": [],
  };

  constructor(chatDetails, displayName, region, stage, customizationParams) {
    this.client = new ChatJSClient(chatDetails, region, stage);
    this.customizationParams = customizationParams || {};
    this.contactId = this.client.getContactId();
    this.thisParticipant = {
      participantId: this.client.getParticipantId(),
      displayName: displayName,
    };
    if (window.connect) {
      if (window.connect.LogManager) {
        this.logger = window.connect.LogManager.getLogger({
          prefix: DEFAULT_PREFIX,
        });
      }
      if (window.connect.csmService) {
        this.csmService = window.connect.csmService;
      }
    }
    if (window.connect && window.connect.LogManager) {
      this.logger = window.connect.LogManager.getLogger({
        prefix: DEFAULT_PREFIX,
      });
    }
  }

  // Callbacks
  onChatDisconnected(callback) {
    this.on("chat-disconnected", function (...rest) {
      callback(...rest);
    });
  }

  onChatClose(callback) {
    this.on("chat-closed", function (...rest) {
      callback(...rest);
    });
  }

  onIncoming(callback) {
    this.on("incoming-message", function (...rest) {
      callback(...rest);
    });
  }

  onOutgoing(callback) {
    this.on("outgoing-message", function (...rest) {
      callback(...rest);
    });
  }

  // Decoratorers
  incomingItemDecorator(item) {
    return item;
  }

  outgoingItemDecorator(item) {
    return item;
  }

  // CHAT API
  openChatSession() {
    this._addEventListeners();
    this._updateContactStatus(CONTACT_STATUS.CONNECTING);
    return this.client.connect().then(
      (response) => {
        this._updateContactStatus(CONTACT_STATUS.CONNECTED);
        return response;
      },
      (error) => {
        this._updateContactStatus(CONTACT_STATUS.DISCONNECTED);
        return Promise.reject(error);
      }
    );
  }

  async endChat() {
    this._stopAuthPolling();
    this._clearAuthPromptTimer();
    this._clearInactivityTimer();
    this._clearGlobalTimers();
    this._clearNuc04Timers();
    this._clearNuc05Timers();
    this._clearUploadWaitTimers();
    await this.client.disconnect();
    this._updateContactStatus(CONTACT_STATUS.DISCONNECTED);
    this._triggerEvent("chat-disconnected");
    this._triggerEvent("chat-closed");
  }

  closeChat() {
    this._triggerEvent("chat-closed");
  }

  // Disconnects the chat and sets DISCONNECTED status (which hides the
  // composer input) but does NOT fire "chat-closed", so the panel stays
  // open and the customer can still read the transcript. Used by the NUC04/
  // NUC05 inactivity goodbye flow: the goodbye message is shown first, then
  // this is called — panel remains visible with the full conversation history.
  async _disconnectKeepingPanelOpen() {
    this._stopAuthPolling();
    this._clearAuthPromptTimer();
    this._clearInactivityTimer();
    this._clearGlobalTimers();
    this._clearNuc04Timers();
    this._clearNuc05Timers();
    this._clearUploadWaitTimers();
    await this.client.disconnect();
    this._updateContactStatus(CONTACT_STATUS.DISCONNECTED);
    this._triggerEvent("chat-disconnected");
    // Deliberately omits "chat-closed" — panel stays open.
  }

  // Guards the three SendEvent-based calls below: ChatMessage.js's InView
  // tracking fires sendReadReceipt() as messages scroll in/out of view
  // (independent of any user action beyond scrolling), and once the contact
  // has actually ended (endChat() - contactStatus becomes DISCONNECTED) the
  // underlying ChatJS session has nothing valid left to send these
  // against. Rather than reject cleanly, ChatJS's own
  // internal response handling throws trying to attach metadata to an
  // undefined response - repeated scrolling repeatedly re-triggers this and
  // is what was freezing the transcript after a chat ended but (per the
  // keep-the-panel-open change) stayed visible and scrollable. Resolving a
  // no-op here instead of calling through avoids all of that.
  // Deliberately checks for DISCONNECTED specifically rather than requiring
  // exactly CONNECTED - CONNECTING/ENDED/ACW are all states where the
  // session is still legitimately reachable, only a fully ended contact
  // isn't.
  _isSendEventSafe() {
    return this.contactStatus !== CONTACT_STATUS.DISCONNECTED;
  }

  sendTypingEvent() {
    this.logger && this.logger.info("Calling SendEvent API for Typing");
    if (!this._isSendEventSafe()) {
      return Promise.resolve();
    }
    return this.client.sendTypingEvent();
  }

  sendReadReceipt(messageId, options) {
    this.logger && this.logger.info("Calling SendEvent API for ReadReceipt", messageId, options);
    if (!this._isSendEventSafe()) {
      return Promise.resolve();
    }
    return this.client.sendReadReceipt(messageId, options);
  }

  sendDeliveredReceipt(messageId, options) {
    this.logger && this.logger.info("Calling SendEvent API for DeliveredReceipt", messageId, options);
    if (!this._isSendEventSafe()) {
      return Promise.resolve();
    }
    return this.client.sendDeliveredReceipt(messageId, options);
  }

  alterOutgoingMessageForViewsIfRequired(data) {
    /**
     * if using guides, expect the response to be of type INTERACTIVE_RESPONSE
     * else take the no match found branch of the view
     */
    const lastIncomingMessageIdx = this._findLastMessageInTranscript(Direction.Incoming, this.transcript);
    if (lastIncomingMessageIdx >= 0) {
      const lastIncomingMessage = this.transcript[lastIncomingMessageIdx];
      try {
        const lastIncomingMessageData = JSON.parse(lastIncomingMessage.content.data);

        if (lastIncomingMessageData.templateType === InteractiveMessageType.VIEW_RESOURCE &&
          data.type !== ContentType.MESSAGE_CONTENT_TYPE.INTERACTIVE_RESPONSE) {
          let temp_message = {
            action: " ", // empty string is not allowed
            data: {content: `${data.text}` },
            templateType: InteractiveMessageType.VIEW_RESOURCE,
            version: '1.0'
          };
          temp_message = JSON.stringify(temp_message);
          data = {text: temp_message, type: ContentType.MESSAGE_CONTENT_TYPE.INTERACTIVE_RESPONSE};
        }

        // Feedback-flow QuickReply answers go out as plain text (so the
        // contact flow / Lex can intent-match them) instead of the
        // interactive.response envelope. Keyed off the incoming prompt's
        // `metadata` marker (or displayStyle "rating"), never off which
        // component rendered it - see flattenFeedbackQuickReplyResponse.
        data = flattenFeedbackQuickReplyResponse(data, lastIncomingMessageData);
      } catch (e) {
        console.debug(`Unable to parse message.content.data. Skipping check for previous view message`);
      }
    }

    return modelUtils.createOutgoingTranscriptItem(
      PARTICIPANT_MESSAGE,
      {data: data.text, type: data.type || ContentType.MESSAGE_CONTENT_TYPE.TEXT_PLAIN},
      this.thisParticipant
    );
  }

  addOutgoingMessage(data) {
    // The customer sent something on their own - cancel any pending nudge
    // timer (AUTH_PROMPT_TIMER_TRIGGER_KEY), inactivity timer, and NUC05
    // follow-up timer (see NUC05_REPROMPT_DELAY_MS above).
    this._clearAuthPromptTimer();
    this._clearInactivityTimer();
    this._clearGlobalTimers();
    this._clearNuc04Timers();
    this._clearNuc05Timers();
    this._clearUploadWaitTimers();
    const message = this.alterOutgoingMessageForViewsIfRequired(data);

    this.logger && this.logger.info(`Adding outgoing message. ContactId: ${this.contactId}`);

    this._shouldAddToTranscript(message) && this._addItemsToTranscript([message]);

    this.isOutgoingMessageInFlight = true;

    // Latency testing: time for a user-typed outgoing message to reach Connect (SendMessage API round trip)
    const outgoingMessageSendStartTime = performance.now();
    this._lastOutgoingSendTime = outgoingMessageSendStartTime;

    this.client
      .sendMessage(message.content)
      .then((response) => {
         this.logger && this.logger.info("send success");
         this.logger && this.logger.info(response);
         this.logger && this.logger.info("[sendMessage] outgoing message UI -> Connect time (ms):", Math.round(performance.now() - outgoingMessageSendStartTime));
        this._shouldAddToTranscript(message) && this._replaceItemInTranscript(message, modelUtils.createTranscriptItemFromSuccessResponse(message, response));

        this.isOutgoingMessageInFlight = false;
        return response;
      })
      .catch((error) => {
       this.logger && this.logger.info("[sendMessage] outgoing message failed after (ms):", Math.round(performance.now() - outgoingMessageSendStartTime));
        this.isOutgoingMessageInFlight = false;

        this._failMessage(message);
      });
  }

  addOutgoingAttachment(attachment) {
    // See addOutgoingMessage above - sending an attachment counts as the
    // customer responding on their own too.
    this._clearAuthPromptTimer();
    this._clearInactivityTimer();
    this._clearGlobalTimers();
    this._clearNuc04Timers();
    this._clearNuc05Timers();
    this._clearUploadWaitTimers();

    // Track per-batch count so _checkAndSendImageUploadStatus knows when
    // all echoes have arrived. Items sent within 10 s of each other (the
    // same ATTACHMENT_SEND_MAX_GAP_SECONDS window used in Utils) belong to
    // the same batch.
    const now = Date.now() / 1000;
    if (this._imageUploadBatch && (now - this._imageUploadBatch.batchTime) <= 10) {
      this._imageUploadBatch.pendingCount++;
    } else {
      this._imageUploadBatch = {pendingCount: 1, resolvedCount: 0, anyApproved: false, batchTime: now};
    }

    const transcriptItem = modelUtils.createOutgoingTranscriptItem(ATTACHMENT_MESSAGE, attachment, this.thisParticipant);
    this._addItemsToTranscript([transcriptItem]);
    this.logger && this.logger.info(`Sending File. ContactId: ${this.contactId}.`);
    return this.sendAttachment(transcriptItem);
  }

  sendAttachment(transcriptItem) {
    const {participantId, displayName} = this.thisParticipant;
    return this.client
      .sendAttachment(transcriptItem.content)
      .then((response) => {
        this.logger && this.logger.info("RESPONSE", response);
        this.logger && this.logger.info("sendAttachment response:", response);
        this.transcript.splice(this.transcript.indexOf(transcriptItem), 1);
        return response;
      })
      .catch((error) => {
        transcriptItem.transportDetails.error = {
          type: error.type,
          message: error.message,
        };

        if (error.type !== AttachmentErrorType.ValidationException) {
          if (error.type === AttachmentErrorType.ServiceQuotaExceededException) {
            transcriptItem.transportDetails.error.message = "Attachment failed to send. The maximum number of attachments allowed, has been reached";
          } else {
            transcriptItem.transportDetails.error.message = "Attachment failed to send";
            transcriptItem.transportDetails.error.retry = () => {
              const newTranscriptItem = modelUtils.createOutgoingTranscriptItem(ATTACHMENT_MESSAGE, transcriptItem.content, {displayName, participantId});
              newTranscriptItem.id = transcriptItem.id;
              this._replaceItemInTranscript(transcriptItem, newTranscriptItem);
              this.sendAttachment(newTranscriptItem);
            };
          }
        }

        this._failMessage(transcriptItem);
      });
  }

  downloadAttachment(attachmentId) {
    return this.client.downloadAttachment(attachmentId);
  }

  describeView(viewTokenObj) {
    return this.client.describeView(viewTokenObj);
  }

  getAuthenticationUrl(sessionId) {
    return this.client.getAuthenticationUrl({
      redirectUri: this.customizationParams.authenticationRedirectUri,
      sessionId: sessionId
    });
  }

  cancelParticipantAuthentication(sessionId) {
    return this.client.cancelParticipantAuthentication({
      sessionId: sessionId
    });
  }

  loadPreviousTranscript() {
   this.logger && this.logger.info("loadPreviousTranscript in single");
    var args = {};
    args.scanDirection = "BACKWARD";
    args.sortOrder = "ASCENDING";
    args.maxResults = 15;
    return this._loadTranscript(args);
  }

  // EVENT HANDLING

  on(eventType, handler) {
    this.logger && this.logger.info(`Event [${eventType}] is on!`);
    if (this._eventHandlers[eventType].indexOf(handler) === -1) {
      this._eventHandlers[eventType].push(handler);
    }
  }

  off(eventType, handler) {
    this.logger && this.logger.info(`Event [${eventType}] is off!`);
    const idx = this._eventHandlers[eventType].indexOf(handler);
    if (idx > -1) {
      this._eventHandlers[eventType].splice(idx, 1);
    }
  }

  _triggerEvent(eventType, payload) {
    this.logger && this.logger.info(`Event [${eventType}] is triggered!`);
    this._eventHandlers[eventType].forEach((handler) => {
      handler(payload);
    });
  }

  _updateTranscript(transcript) {
    this.transcript = transcript;
    this._triggerEvent("transcript-changed", transcript);
  }

  _updateTypingParticipants(typingParticipants) {
    this.typingParticipants = typingParticipants;
    this._triggerEvent("typing-participants-changed", typingParticipants);
  }

  _updateContactStatus(contactStatus) {
    this.contactStatus = contactStatus;
    this._triggerEvent("contact-status-changed", contactStatus);
  }

  _addEventListeners() {
    this.client.onMessage((data) => {
      this._handleIncomingData(data);
    });
    this.client.onTyping((data) => {
      this._handleTypingEvent(data);
    });
    this.client.onAutoDisconnection(data => {
      this._handleIdleEvent(data);
    });
    this.client.onParticipantReturned(data => {
      this._handleIdleEvent(data);
    });
    this.client.onParticipantIdle(data => {
      this._handleIdleEvent(data);
    });
    this.client.onChatRehydrated( async data => {
      await this._handleChatRehydrated(data);
    });
    this.client.onReadReceipt((data) => {
      this._handleMessageReceipt("read", data);
    });
    this.client.onDeliveredReceipt((data) => {
      this._handleMessageReceipt("delivered", data);
    });

    this.client.onEnded((data) => {
      this._handleEndedEvent(data);
    });
    this.client.onAuthenticationInitiated(async data => {
      await this._handleAuthenticationInitiated(data);
    });
    this.client.onAuthenticationTimeout(async data => {
      await this._handleAuthenticationLifecycleEvent(data);
    });
    this.client.onAuthenticationFailed(async data => {
      await this._handleAuthenticationLifecycleEvent(data);
    });
    this.client.onAuthenticationSuccessful(async data => {
      await this._handleAuthenticationLifecycleEvent(data);
    });
    this.client.onAuthenticationCanceled(async data => {
      await this._handleAuthenticationLifecycleEvent(data);
    });
    this.client.onParticipantDisplayNameUpdated(async data => {
      this.authenticatedParticipantDisplayName = data.data.DisplayName;
    });
    this.client.onConnectionEstablished(async () => {
      await this._loadLatestTranscript();
      await this._resumePersistedAuthPolling();
    });
  }

  _handleIdleEvent(data) {
    var eventDetails = data.data;
    var item = modelUtils.createItemFromIncoming(eventDetails);
    if (item) {
      this._shouldAddToTranscript(item) && this._addItemsToTranscript([item]);
    }
  }
  
  async _handleChatRehydrated(data) {
    // Setting up 1 sec delay so it does not load transcript immediately when customer joins the chat
    await new Promise(resolve => setTimeout(resolve, 1000));
    try {
      // Call to load previous transcript
      await this.loadPreviousTranscript({maxResults:30});
      // Call again if needed with nextToken
      if(this.nextToken){
        await this.loadPreviousTranscript({maxResults:30});
      }
    } catch (err) {
      console.log("Error while loading previous transcript in _handleChatRehydrated", err);
    }
  }

  // TRANSCRIPT
  _loadLatestTranscript() {
    this.logger && this.logger.info("loadPreviousTranscript in single");
    return this._loadTranscript({
      scanDirection: "BACKWARD",
      sortOrder: "ASCENDING",
      maxResults: 15,
    });
  }

  _loadTranscript(args) {
    if (this.nextToken) {
      args["nextToken"] = this.nextToken;
    }
    return this.client
      .getTranscript(args)
      .then(async response => {
        var incomingDataList = response.data.Transcript;
        this.nextToken = response.data.NextToken;
        const transcriptItems = incomingDataList
          .map((data) => ({
            data,
            transcriptItem: modelUtils.createItemFromIncoming(data, this.thisParticipant),
          }))
          // Drop the widget's own past hidden/silent sends entirely - see
          // _isKnownSilentMessage's own comment for why history needs this
          // same check too, not just the live echo path below.
          .filter(({data, transcriptItem}) => !this._isKnownSilentMessage(data, transcriptItem))
          .map(({transcriptItem}) => {
            // Strip any hidden flow marker (e.g. start_15s_timer,
            // _start_auth_polling) before it ever reaches the transcript -
            // see _stripHiddenMarkersForHistoryItem's own comment for why
            // this only strips, never re-arms the timer/polling it signals.
            this._stripHiddenMarkersForHistoryItem(transcriptItem);
            return transcriptItem;
          });
        // call describeview to get the view if the newest message is a view message
        let lastItem = transcriptItems.pop();
        if (modelUtils.isViewMessage(lastItem) && lastItem.content.type === ContentType.MESSAGE_CONTENT_TYPE.INTERACTIVE_MESSAGE)
          await this._describeAndProcessView(lastItem);
        transcriptItems.push(lastItem);

        this._addItemsToTranscript(transcriptItems);
        // A lockout already in history was handed off in an earlier page
        // load - just remember it, never re-send.
        this._checkForAttachmentRejectionLimit(false);
      })
      .catch((err) => {
        console.log("CustomerUI", "ChatSession", "transcript fetch error: ", err);
      });
  }

  _handleIncomingData(dataInput) {
    var data = dataInput.data;
    var item = modelUtils.createItemFromIncoming(data, this.thisParticipant);

    // Connect echoes a CUSTOMER participant's own sent message back over
    // this same websocket - _sendSilentMessageToBot relies on catching
    // that echo HERE and dropping it entirely, before it reaches any other
    // processing (typing updates, delivered receipts, the transcript),
    // since there's no optimistic transcript entry to begin with for it to
    // de-duplicate against like a normal typed message has.
    if (this._isKnownSilentMessage(data, item)) {
      return;
    }

    // Strips AUTH_POLLING_TRIGGER_KEY out of the message (if present) and
    // starts polling - deliberately before anything else touches `item`,
    // so the stripped text is what ends up in the transcript further down,
    // never the raw marker.
    this._checkForAuthPollingTrigger(item);
    // Same idea for AUTH_PROMPT_TIMER_TRIGGER_KEY - strips it and starts
    // the 15s "are you still there?" nudge timer.
    this._checkForAuthPromptTimerTrigger(item);
    // Same idea for INACTIVITY_TIMER_TRIGGER_KEY - strips it and starts
    // the 90s Agentic CX inactivity timer.
    this._checkForInactivityTimerTrigger(item);

   this.logger && this.logger.info("_handleIncomingData item created");
    console.log(item);

    // Latency testing: log the ms difference between the last Incoming and last Outgoing message (sentTime is in seconds)
    if (
      this._lastOutgoingSendTime &&
      item && item.transportDetails &&
      item.transportDetails.direction === Direction.Incoming &&
      modelUtils.isTypeMessageOrAttachment(item.type)
    ) {
      // ANSI codes render green in Chrome/Edge DevTools; the ChatJS logger flattens args, so %c styling isn't possible.
      this.logger && this.logger.info(`\x1b[32m[responseTime] outgoing message sent -> incoming message received (ms): ${Math.round(performance.now() - this._lastOutgoingSendTime)}\x1b[0m`);
      // Only the first reply after each sent message is measured.
      this._lastOutgoingSendTime = null;
    }

    if (item) {
      if (!this._isRoundtripMessage(data) && (item.messageCompleted === undefined || item.messageCompleted === true)) {
        this._updateTypingParticipantsUsingIncoming(item);
      }
      this.logger && this.logger.info("_handleIncomingData item created");

      const {transportDetails, type, participantRole} = item;
      if (transportDetails.direction === Direction.Incoming) {
        this._triggerEvent("incoming-message", data);
        if (modelUtils.isTypeMessageOrAttachment(type)) {
          // Inactivity timer routing:
          //  EnableFileUpload  → upload-wait timer (see UPLOAD_REPROMPT_DELAY_MS)
          //  SimpleEscalation  → NUC04: 90s re-prompt, 30s goodbye + disconnect
          //  FeedbackChat      → NUC05: 90s "Sorry" + re-prompt, 30s goodbye + disconnect
          //  Everything else   → Global: 90s re-prompt, 30s silent NUC05 trigger to bot
          if (modelUtils.isEnableFileUploadIconMessage(item)) {
            this._clearInactivityTimer();
            this._clearGlobalTimers();
            this._clearNuc04Timers();
            this._clearNuc05Timers();
            this._startUploadWaitTimer(item);
          } else if (modelUtils.isSimpleEscalationMessage(item)) {
            this._clearUploadWaitTimers();
            this._clearGlobalTimers();
            this._clearNuc05Timers();
            this._startNuc04Timer(item);
          } else if (modelUtils.isFeedbackChatMessage(item)) {
            this._clearUploadWaitTimers();
            this._clearGlobalTimers();
            this._clearNuc04Timers();
            this._startNuc05Timer(item);
          } else {
            this._clearUploadWaitTimers();
            this._clearNuc04Timers();
            this._clearNuc05Timers();
            // See _isAwaitingLogin above - the bot is already running its
            // own up-to-10-minute login window (15s nudge + auth polling),
            // so the global 90s/30s re-prompt rule sits out entirely until
            // that concludes, rather than racing it.
            if (this._isAwaitingLogin) {
              this._clearGlobalTimers();
            } else {
              this._startGlobalRepromptTimer(item);
            }
          }
        }
        if (modelUtils.isTypeMessageOrAttachment(type) && modelUtils.isParticipantAgentOrCustomer(participantRole)) {
          this.sendDeliveredReceipt(
            item.id,
            type === ATTACHMENT_MESSAGE
              ? {
                  disableThrottle: true,
                }
              : {}
          );
        }
        // check if this is a guides message
        if (modelUtils.isViewMessage(item)) {
          return this._describeAndProcessView(item).then(() => {
            this._addItemsToTranscript([item]);
          });
        }
      }
      else {
        this._triggerEvent("outgoing-message", data);
      }

      const shouldBypassAddItemToTranscript = this.isOutgoingMessageInFlight === true && item.participantRole === PARTICIPANT_TYPES.CUSTOMER;

      if (!shouldBypassAddItemToTranscript) {
        this._shouldAddToTranscript(item) && this._addItemsToTranscript([item]);
      }
      if (type === ATTACHMENT_MESSAGE && transportDetails.direction === Direction.Outgoing) {
        this._handleOutgoingAttachmentResult(item);
      }
    } else {
      this.logger && this.logger.info("_handleIncomingData NOT NOT item created");
    }
  }

  // ─── Guest -> authenticated mid-chat: contact-attribute sync ───
  // See AUTH_POLLING_TRIGGER_KEY above.
  // Shared by _checkForAuthPollingTrigger/_checkForAuthPromptTimerTrigger
  // below AND _loadTranscript's historical-item pass - strips `markerKey`
  // (and any whitespace left behind) out of `item.content.data` in place,
  // returning whether it was actually present. Never shows the raw marker
  // in the transcript either way; whether to also act on it (start a
  // timer) is entirely up to the caller.
  _stripHiddenMarker(item, markerKey) {
    if (!item || !item.content || typeof item.content.data !== "string") {
      return false;
    }
    if (
      item.content.type !== ContentType.MESSAGE_CONTENT_TYPE.TEXT_PLAIN &&
      item.content.type !== ContentType.MESSAGE_CONTENT_TYPE.TEXT_MARKDOWN
    ) {
      return false;
    }
    if (item.content.data.indexOf(markerKey) === -1) {
      return false;
    }
    item.content.data = item.content.data.split(markerKey).join("").trim();
    return true;
  }

  _checkForAuthPollingTrigger(item) {
    if (this._stripHiddenMarker(item, AUTH_POLLING_TRIGGER_KEY)) {
      this._startAuthPolling();
    }
  }

  _startAuthPolling() {
    if (this._authPollingTimer) {
      return; // already polling - the trigger message arriving again shouldn't start a second interval
    }
    this.logger && this.logger.info("Auth polling trigger received - polling for customer authentication.");
    this._authPollingStartedAt = Date.now();
    this._persistAuthPollingStartedAt();
    this._authPollingTimer = setInterval(() => {
      this._pollCustomerAuthentication();
    }, AUTH_POLLING_INTERVAL_MS);
    if (typeof this._authPollingTimer.unref === "function") {
      this._authPollingTimer.unref();
    }
    // Deliberately no immediate check here - AUTH_POLLING_MAX_DURATION_MS /
    // AUTH_POLLING_INTERVAL_MS must equal exactly 20 checks (the spec:
    // "every 30 seconds for 10 minutes, total of 20 checks, fail
    // authentication after check 20"). An extra immediate check would make
    // it 21.
  }

  _stopAuthPolling() {
    if (this._authPollingTimer) {
      clearInterval(this._authPollingTimer);
      this._authPollingTimer = null;
    }
    this._authPollingStartedAt = null;
    this._clearPersistedAuthPollingStartedAt();
    // Closes the login window opened in _checkForAuthPromptTimerTrigger -
    // every path that concludes it (customer authenticated, polling timed
    // out after AUTH_POLLING_MAX_DURATION_MS, or the session/chat ending
    // outright) calls this, so it's the single place to reopen the global
    // re-prompt rule back up.
    this._isAwaitingLogin = false;
  }

  // See AUTH_POLLING_STORAGE_PREFIX above. Scoped by contactId, same as
  // _silentMessageLockKey, so a resumed chat (same contactId) finds its own
  // persisted start time and an unrelated new chat never collides with it.
  _authPollingStorageKey() {
    return `${AUTH_POLLING_STORAGE_PREFIX}${this.contactId}`;
  }

  _persistAuthPollingStartedAt() {
    try {
      window.localStorage.setItem(this._authPollingStorageKey(), String(this._authPollingStartedAt));
    } catch (e) {
      // localStorage unavailable (private browsing, disabled storage, ...)
      // - polling still works for this page load, it just won't survive a
      // full reload.
    }
  }

  _clearPersistedAuthPollingStartedAt() {
    try {
      window.localStorage.removeItem(this._authPollingStorageKey());
    } catch (e) {
      // ignore - nothing to clean up if storage was never reachable
    }
  }

  // Called once per connection-establish (see onConnectionEstablished) -
  // restores an in-progress login-wait window across a full page reload
  // (e.g. the customer navigates to a separate login page and logs in
  // there). Without this, _authPollingStartedAt/_authPollingTimer being
  // plain in-memory fields means a reload mid-window would silently
  // abandon it: polling would neither resume nor time out, it would just
  // stop. A same-page reconnect blip (not a real reload) is a harmless
  // no-op here, since _authPollingTimer is already set in that case.
  async _resumePersistedAuthPolling() {
    if (this._authPollingTimer) {
      return;
    }
    let startedAt;
    try {
      const raw = window.localStorage.getItem(this._authPollingStorageKey());
      startedAt = raw ? parseInt(raw, 10) : null;
    } catch (e) {
      return;
    }
    if (!startedAt || Number.isNaN(startedAt)) {
      return;
    }
    if (Date.now() - startedAt >= AUTH_POLLING_MAX_DURATION_MS) {
      // Took longer than 10 minutes to log in and come back - conclude the
      // window exactly as a same-page timeout would, rather than silently
      // resuming a window that's already over.
      this._clearPersistedAuthPollingStartedAt();
      this._sendSilentMessageToBot(AUTH_POLLING_TIMEOUT_SILENT_MESSAGE, this._silentMessageLockKey("auth_poll_timeout"));
      return;
    }
    this._isAwaitingLogin = true;
    this._authPollingStartedAt = startedAt;
    this._authPollingTimer = setInterval(() => {
      this._pollCustomerAuthentication();
    }, AUTH_POLLING_INTERVAL_MS);
    if (typeof this._authPollingTimer.unref === "function") {
      this._authPollingTimer.unref();
    }
    // Real time already passed while the page was away - check right away
    // instead of waiting up to another AUTH_POLLING_INTERVAL_MS to find out
    // the customer already logged in.
    await this._pollCustomerAuthentication();
  }

  async _pollCustomerAuthentication() {
    let context;
    try {
      if (!window.ElcAmazonConnect || typeof window.ElcAmazonConnect.getCustomerContext !== "function") {
        return;
      }
      context = await window.ElcAmazonConnect.getCustomerContext();
    } catch (e) {
      this.logger && this.logger.error("getCustomerContext() failed during auth polling.", e);
      return;
    }
    if (!context || context.authenticated !== true) {
      // Still a guest - give up once AUTH_POLLING_MAX_DURATION_MS has
      // passed since polling started, rather than polling forever.
      if (this._authPollingStartedAt && Date.now() - this._authPollingStartedAt >= AUTH_POLLING_MAX_DURATION_MS) {
        this._stopAuthPolling();
        this._sendSilentMessageToBot(AUTH_POLLING_TIMEOUT_SILENT_MESSAGE, this._silentMessageLockKey("auth_poll_timeout"));
      }
      return;
    }
    this._stopAuthPolling();
    await this._handleCustomerAuthenticated(context);
  }

  // See AUTH_PROMPT_TIMER_TRIGGER_KEY above.
  _checkForAuthPromptTimerTrigger(item) {
    if (this._stripHiddenMarker(item, AUTH_PROMPT_TIMER_TRIGGER_KEY)) {
      // Opens the login window - see _isAwaitingLogin above. Set on every
      // occurrence (including debounced duplicates/re-prompts below), not
      // just the first, so the window stays open for as long as the bot
      // keeps nudging toward login.
      this._isAwaitingLogin = true;
      // See AUTH_PROMPT_TRIGGER_DEBOUNCE_MS above - the bot has been
      // observed to send the same prompt twice in quick succession; treat
      // a retrigger that close to the last one as that same duplicate
      // rather than a fresh prompt, so it doesn't restart the clock.
      const now = Date.now();
      if (this._lastAuthPromptTriggerAt && now - this._lastAuthPromptTriggerAt < AUTH_PROMPT_TRIGGER_DEBOUNCE_MS) {
        return;
      }
      // item.id is the server-assigned message id carrying this
      // occurrence's trigger - every open tab sees the exact same id for
      // it, so it scopes the send-lock to THIS occurrence rather than the
      // whole session (see _startAuthPromptTimer's own comment for why
      // that distinction matters here).
      this._startAuthPromptTimer(item.id);
      // Set after _startAuthPromptTimer, which clears this via
      // _clearAuthPromptTimer() as part of its own re-arm - setting it
      // before would have it immediately wiped back to null.
      this._lastAuthPromptTriggerAt = now;
    }
  }

  // Called for every item loaded from transcript HISTORY (_loadTranscript -
  // reconnect/page-reload/resume via _loadLatestTranscript, and
  // loadPreviousTranscript's own "load more" / chat-rehydrate use) rather
  // than live over the websocket (_handleIncomingData above). These markers
  // must never reach the UI there either - otherwise a reload mid-flow
  // shows the raw "start_15s_timer"/"_start_auth_polling" text verbatim,
  // since _loadTranscript's items never went through _handleIncomingData's
  // stripping. Deliberately strips ONLY, never re-triggers
  // _startAuthPolling()/_startAuthPromptTimer(): these items already
  // happened in a previous moment (possibly a previous page load, possibly
  // long past their 15s/10min window), so blindly restarting that timer for
  // an old message every time the page reloads would trade this display
  // bug for stale/duplicate timer behavior instead of just fixing it.
  _stripHiddenMarkersForHistoryItem(item) {
    this._stripHiddenMarker(item, AUTH_POLLING_TRIGGER_KEY);
    this._stripHiddenMarker(item, AUTH_PROMPT_TIMER_TRIGGER_KEY);
    this._stripHiddenMarker(item, INACTIVITY_TIMER_TRIGGER_KEY);
  }

  _startAuthPromptTimer(triggerItemId) {
    // Re-arm on every occurrence (unlike auth polling's one-shot guard) -
    // each one represents a fresh guest/login prompt being shown, so each
    // should get its own full nudge window. The send-lock below is keyed
    // by triggerItemId (this specific occurrence), not just the contact,
    // so a later occurrence in the same session is never blocked by an
    // earlier one's lock.
    this._clearAuthPromptTimer();
    this._authPromptTimer = setTimeout(() => {
      this._authPromptTimer = null;
      this._sendSilentMessageToBot(AUTH_PROMPT_TIMEOUT_SILENT_MESSAGE, this._silentMessageLockKey(`auth_prompt_timeout_${triggerItemId}`));
    }, AUTH_PROMPT_TIMER_MS);
    if (typeof this._authPromptTimer.unref === "function") {
      this._authPromptTimer.unref();
    }
  }

  _clearAuthPromptTimer() {
    if (this._authPromptTimer) {
      clearTimeout(this._authPromptTimer);
      this._authPromptTimer = null;
    }
    // Cleared because the nudge cycle is over (user responded, chat ended,
    // etc.) - don't let a stale timestamp debounce away a later, unrelated
    // prompt occurrence.
    this._lastAuthPromptTriggerAt = null;
  }

  // ─── Agentic CX inactivity timer ───
  // See INACTIVITY_TIMER_TRIGGER_KEY above.
  _checkForInactivityTimerTrigger(item) {
    if (this._stripHiddenMarker(item, INACTIVITY_TIMER_TRIGGER_KEY)) {
      // Paused while an EnableFileUpload prompt is the latest message - see
      // UPLOAD_REPROMPT_DELAY_MS above.
      if (modelUtils.isEnableFileUploadIconMessage(item)) {
        return;
      }
      // item.id scopes the send-lock to THIS occurrence - same reasoning
      // as _checkForAuthPromptTimerTrigger's own comment above.
      this._startInactivityTimer(item.id);
    }
  }

  _startInactivityTimer(triggerItemId) {
    // Re-arm on every occurrence so a new trigger message always resets the
    // window - never run two timers at once. The send-lock is keyed by
    // triggerItemId (this specific occurrence) - see
    // _sendSilentMessageToBot/_claimSilentMessageSendLock above for why
    // every open tab independently reacting to the same marker needs this.
    this._clearInactivityTimer();
    this._inactivityTimer = setTimeout(() => {
      this._inactivityTimer = null;
      this._sendSilentMessageToBot(INACTIVITY_TIMER_SILENT_MESSAGE, this._silentMessageLockKey(`inactivity_timeout_${triggerItemId}`));
    }, INACTIVITY_TIMER_MS);
    if (typeof this._inactivityTimer.unref === "function") {
      this._inactivityTimer.unref();
    }
  }

  _clearInactivityTimer() {
    if (this._inactivityTimer) {
      clearTimeout(this._inactivityTimer);
      this._inactivityTimer = null;
    }
  }

  // ─── NUC05 follow-up timer (FeedbackChat inactivity flow) ───
  // Triggered only when a FeedbackChat modality arrives (see _handleIncomingData).
  // Stage 1: waits NUC05_REPROMPT_DELAY_MS (90s), then shows "Sorry" notice + re-prompts.
  // Stage 2: waits NUC05_FOLLOWUP_DELAY_MS (30s), then shows goodbye notice + ends chat.
  _startNuc05Timer(triggerItem) {
    this._clearNuc05Timers();
    this._nuc05RepromptTimer = setTimeout(() => {
      this._nuc05RepromptTimer = null;
      this._handleNuc05Reprompt(triggerItem);
    }, NUC05_REPROMPT_DELAY_MS);
    if (typeof this._nuc05RepromptTimer.unref === "function") {
      this._nuc05RepromptTimer.unref();
    }
  }

  // Stage 1 (90s) elapsed with no reply: inject "Sorry" notice + re-show the
  // FeedbackChat message locally, then start stage 2 (30s).
  _handleNuc05Reprompt(triggerItem) {
    const triggerItemId = triggerItem.repromptOfItemId || triggerItem.id;

    const sorryNotice = modelUtils.createLocalIncomingNotice(
      "Sorry, I didn't get your response.",
      this.transcript[this.transcript.length - 1]
    );
    this._addItemsToTranscript([sorryNotice]);

    const lastItem = this.transcript[this.transcript.length - 1];
    const lastSentTime =
      lastItem && lastItem.transportDetails && typeof lastItem.transportDetails.sentTime === "number"
        ? lastItem.transportDetails.sentTime
        : 0;
    const repromptItem = {
      ...triggerItem,
      id: `${triggerItemId}-reprompt-${Date.now()}`,
      repromptOfItemId: triggerItemId,
      sourceItemId: triggerItemId,
      isLocalNotice: true,
      transportDetails: {
        ...triggerItem.transportDetails,
        sentTime: Math.max(Date.now() / 1000, lastSentTime + 0.001),
      },
    };
    this._addItemsToTranscript([repromptItem]);

    this._nuc05FollowUpTimer = setTimeout(() => {
      this._nuc05FollowUpTimer = null;
      const goodbyeNotice = modelUtils.createLocalIncomingNotice(
        "Thank you for connecting with us today.",
        this.transcript[this.transcript.length - 1]
      );
      this._addItemsToTranscript([goodbyeNotice]);
      setTimeout(() => this._disconnectKeepingPanelOpen(), 1000);
    }, NUC05_FOLLOWUP_DELAY_MS);
    if (typeof this._nuc05FollowUpTimer.unref === "function") {
      this._nuc05FollowUpTimer.unref();
    }
  }

  _clearNuc05Timers() {
    if (this._nuc05RepromptTimer) {
      clearTimeout(this._nuc05RepromptTimer);
      this._nuc05RepromptTimer = null;
    }
    if (this._nuc05FollowUpTimer) {
      clearTimeout(this._nuc05FollowUpTimer);
      this._nuc05FollowUpTimer = null;
    }
  }

  // ─── NUC04 inactivity timer (SimpleEscalation modality) ───
  // Stage 1: waits 90s, then re-prompts the original message locally (no "Sorry" text).
  // Stage 2: waits 30s, then shows goodbye notice and ends the chat.
  _startNuc04Timer(triggerItem) {
    this._clearNuc04Timers();
    this._nuc04RepromptTimer = setTimeout(() => {
      this._nuc04RepromptTimer = null;
      this._handleNuc04Reprompt(triggerItem);
    }, NUC04_REPROMPT_DELAY_MS);
    if (typeof this._nuc04RepromptTimer.unref === "function") {
      this._nuc04RepromptTimer.unref();
    }
  }

  // Stage 1 (90s) elapsed: re-show the SimpleEscalation message locally (no
  // "Sorry" notice — NUC04 spec only asks for a re-prompt), then start stage 2.
  _handleNuc04Reprompt(triggerItem) {
    const triggerItemId = triggerItem.repromptOfItemId || triggerItem.id;
    const lastItem = this.transcript[this.transcript.length - 1];
    const lastSentTime =
      lastItem && lastItem.transportDetails && typeof lastItem.transportDetails.sentTime === "number"
        ? lastItem.transportDetails.sentTime
        : 0;
    const repromptItem = {
      ...triggerItem,
      id: `${triggerItemId}-nuc04reprompt-${Date.now()}`,
      repromptOfItemId: triggerItemId,
      sourceItemId: triggerItemId,
      isLocalNotice: true,
      transportDetails: {
        ...triggerItem.transportDetails,
        sentTime: Math.max(Date.now() / 1000, lastSentTime + 0.001),
      },
    };
    this._addItemsToTranscript([repromptItem]);

    this._nuc04FollowUpTimer = setTimeout(() => {
      this._nuc04FollowUpTimer = null;
      const goodbyeNotice = modelUtils.createLocalIncomingNotice(
        "Thank you for connecting with us today.",
        this.transcript[this.transcript.length - 1]
      );
      this._addItemsToTranscript([goodbyeNotice]);
      setTimeout(() => this._disconnectKeepingPanelOpen(), 1000);
    }, NUC04_FOLLOWUP_DELAY_MS);
    if (typeof this._nuc04FollowUpTimer.unref === "function") {
      this._nuc04FollowUpTimer.unref();
    }
  }

  _clearNuc04Timers() {
    if (this._nuc04RepromptTimer) {
      clearTimeout(this._nuc04RepromptTimer);
      this._nuc04RepromptTimer = null;
    }
    if (this._nuc04FollowUpTimer) {
      clearTimeout(this._nuc04FollowUpTimer);
      this._nuc04FollowUpTimer = null;
    }
  }

  // ─── Global inactivity timer (all messages except EnableFileUpload / SimpleEscalation / FeedbackChat) ───
  // Stage 1: waits 90s, then re-shows the same trigger message locally (no "Sorry" text).
  // Stage 2: waits 30s, then sends NUC05_TIMEOUT_SILENT_MESSAGE silently to the bot.
  // No client-side disconnect — the bot/ACXD flow handles ending the contact.
  _startGlobalRepromptTimer(triggerItem) {
    this._clearGlobalTimers();
    this._globalRepromptTimer = setTimeout(() => {
      this._globalRepromptTimer = null;
      this._handleGlobalReprompt(triggerItem);
    }, GLOBAL_REPROMPT_DELAY_MS);
    if (typeof this._globalRepromptTimer.unref === "function") {
      this._globalRepromptTimer.unref();
    }
  }

  // Stage 1 (90s) elapsed: re-show the trigger message locally, then start stage 2 (30s).
  _handleGlobalReprompt(triggerItem) {
    const triggerItemId = triggerItem.repromptOfItemId || triggerItem.id;
    const lastItem = this.transcript[this.transcript.length - 1];
    const lastSentTime =
      lastItem && lastItem.transportDetails && typeof lastItem.transportDetails.sentTime === "number"
        ? lastItem.transportDetails.sentTime
        : 0;
    const repromptItem = {
      ...triggerItem,
      id: `${triggerItemId}-globalreprompt-${Date.now()}`,
      repromptOfItemId: triggerItemId,
      sourceItemId: triggerItemId,
      isLocalNotice: true,
      transportDetails: {
        ...triggerItem.transportDetails,
        sentTime: Math.max(Date.now() / 1000, lastSentTime + 0.001),
      },
    };
    this._addItemsToTranscript([repromptItem]);

    this._globalFollowUpTimer = setTimeout(() => {
      this._globalFollowUpTimer = null;
      this._sendSilentMessageToBot(
        NUC05_TIMEOUT_SILENT_MESSAGE,
        this._silentMessageLockKey(`global_nuc05_timeout_${triggerItemId}`)
      );
    }, GLOBAL_FOLLOWUP_DELAY_MS);
    if (typeof this._globalFollowUpTimer.unref === "function") {
      this._globalFollowUpTimer.unref();
    }
  }

  _clearGlobalTimers() {
    if (this._globalRepromptTimer) {
      clearTimeout(this._globalRepromptTimer);
      this._globalRepromptTimer = null;
    }
    if (this._globalFollowUpTimer) {
      clearTimeout(this._globalFollowUpTimer);
      this._globalFollowUpTimer = null;
    }
  }

  // See NUC05_ATTACHMENT_REJECTION_SILENT_MESSAGE above. `isLive` is true
  // only when the rejection just arrived over the websocket in this page
  // load; history loads only record the lockout so a reload never re-sends.
  // Returns true only when it just handed the chat off to NUC05.
  _checkForAttachmentRejectionLimit(isLive) {
    const {lockedOut, lockoutAttemptId} =
      modelUtils.getAttachmentRejectionState(this.transcript, MAX_ATTACHMENT_REUPLOAD_ATTEMPTS);
    if (!lockedOut || !lockoutAttemptId || this._handledAttachmentLockoutIds.has(lockoutAttemptId)) {
      return false;
    }
    this._handledAttachmentLockoutIds.add(lockoutAttemptId);
    if (!isLive) {
      return false;
    }
    this._clearGlobalTimers();
    this._clearNuc04Timers();
    this._clearNuc05Timers();
    this._clearUploadWaitTimers();
    this._sendSilentMessageToBot(
      NUC05_ATTACHMENT_REJECTION_SILENT_MESSAGE,
      this._silentMessageLockKey(`nuc05_attachment_rejection_${lockoutAttemptId}`)
    );
    return true;
  }

  // Live result (echo/moderation status) of the customer's own upload. A
  // blocked upload gets no bot reply (its notice is render-only - see
  // ChatTranscriptor's buildRejectionNoticeItem), so while the customer is
  // still on an EnableFileUpload step and has re-attempts left, the
  // image-upload wait restarts from the top for their next try.
  _handleOutgoingAttachmentResult(item) {
    // Always run per-batch status check first so the silent message fires
    // regardless of the subsequent rejection-limit / reprompt logic.
    this._checkAndSendImageUploadStatus(item);

    if (this._checkForAttachmentRejectionLimit(true)) {
      return;
    }
    const {newestAttemptRejected, lockedOut} =
      modelUtils.getAttachmentRejectionState(this.transcript, MAX_ATTACHMENT_REUPLOAD_ATTEMPTS);
    if (!newestAttemptRejected || lockedOut) {
      return;
    }
    const prompt = this._findLatestIncomingMessage();
    if (prompt && modelUtils.isEnableFileUploadIconMessage(prompt)) {
      this._startUploadWaitTimer(prompt);
    }
  }

  // Tracks per-batch moderation results. Once every attachment in a single
  // composer send has been echoed back with a Status, sends one of:
  //   "Image uploaded"     – at least one APPROVED
  //   "Image not uploaded" – all REJECTED
  // Both are added to KNOWN_SILENT_MESSAGE_TEXTS so they are never shown
  // in the widget transcript.
  _checkAndSendImageUploadStatus(item) {
    if (!this._imageUploadBatch) {
      return;
    }
    const attachment = item && item.Attachments && item.Attachments[0];
    if (!attachment || !attachment.Status) {
      return;
    }
    if (attachment.Status === AttachmentStatus.APPROVED) {
      this._imageUploadBatch.anyApproved = true;
    }
    this._imageUploadBatch.resolvedCount++;
    if (this._imageUploadBatch.resolvedCount >= this._imageUploadBatch.pendingCount) {
      const message = this._imageUploadBatch.anyApproved
        ? IMAGE_UPLOAD_SUCCESS_SILENT_MESSAGE
        : IMAGE_UPLOAD_FAILED_SILENT_MESSAGE;
      this._sendSilentMessageToBot(
        message,
        this._silentMessageLockKey(`image_upload_status_${this._imageUploadBatch.batchTime}`)
      );
      this._imageUploadBatch = null;
    }
  }

  _findLatestIncomingMessage() {
    for (let i = this.transcript.length - 1; i >= 0; i--) {
      const item = this.transcript[i];
      if (
        item && item.transportDetails &&
        item.transportDetails.direction === Direction.Incoming &&
        modelUtils.isTypeMessageOrAttachment(item.type)
      ) {
        return item;
      }
    }
    return null;
  }

  // ─── Image-upload wait timer ───
  // See UPLOAD_REPROMPT_DELAY_MS above. Stage 1 (5min) -> re-show the
  // prompt -> stage 2 (30s) -> NUC05. Never runs alongside itself.
  _startUploadWaitTimer(promptItem) {
    this._clearUploadWaitTimers();
    const promptId = promptItem.repromptOfItemId || promptItem.id;
    this._uploadRepromptTimer = setTimeout(() => {
      this._uploadRepromptTimer = null;
      this._repromptUploadStep(promptItem);
      this._uploadFollowUpTimer = setTimeout(() => {
        this._uploadFollowUpTimer = null;
        this._sendSilentMessageToBot(NUC05_TIMEOUT_SILENT_MESSAGE, this._silentMessageLockKey(`nuc05_upload_timeout_${promptId}`));
      }, UPLOAD_FOLLOWUP_DELAY_MS);
      if (typeof this._uploadFollowUpTimer.unref === "function") {
        this._uploadFollowUpTimer.unref();
      }
    }, UPLOAD_REPROMPT_DELAY_MS);
    if (typeof this._uploadRepromptTimer.unref === "function") {
      this._uploadRepromptTimer.unref();
    }
  }

  // Re-shows the EnableFileUpload prompt as a fresh local-only copy at the
  // bottom of the transcript (never sent to Connect). sourceItemId keeps
  // any read receipt pointed at the real Connect item.
  _repromptUploadStep(promptItem) {
    const promptId = promptItem.repromptOfItemId || promptItem.id;
    const lastItem = this.transcript[this.transcript.length - 1];
    const lastSentTime = lastItem && lastItem.transportDetails && typeof lastItem.transportDetails.sentTime === "number"
      ? lastItem.transportDetails.sentTime
      : 0;
    const repromptItem = {
      ...promptItem,
      id: `${promptId}-reprompt-${Date.now()}`,
      repromptOfItemId: promptId,
      sourceItemId: promptId,
      transportDetails: {
        ...promptItem.transportDetails,
        sentTime: Math.max(Date.now() / 1000, lastSentTime + 0.001),
      },
    };
    this._addItemsToTranscript([repromptItem]);
  }

  _clearUploadWaitTimers() {
    if (this._uploadRepromptTimer) {
      clearTimeout(this._uploadRepromptTimer);
      this._uploadRepromptTimer = null;
    }
    if (this._uploadFollowUpTimer) {
      clearTimeout(this._uploadFollowUpTimer);
      this._uploadFollowUpTimer = null;
    }
  }

  // Pushes the newly-known customer attributes onto the live contact, then
  // lets the bot/VA know login happened (see _sendSilentMessageToBot) so it
  // can continue the flow as an authenticated customer.
  async _handleCustomerAuthenticated(context) {
    const attributes = {};
    if (context.firstName) attributes.firstName = context.firstName;
    if (context.lastName) attributes.lastName = context.lastName;
    if (context.email) attributes.email = context.email;
    if (context.customerId) attributes.customerId = String(context.customerId);
    // Match the same attribute keys buildContactAttributes() (launcher.js)
    // already sends at chat-start time, so this mid-chat update is just as
    // complete as the initial set. customerLoggedIn is hardcoded "Yes"
    // unconditionally - this method only ever runs once the caller has
    // already confirmed context.authenticated === true, so it's always
    // correct here.
    attributes.userLoggedIn = "Yes";
    if (context.firstName) attributes.firstName = context.firstName;

    const apiGatewayEndpoint = this.customizationParams.apiGatewayEndpoint;
    if (apiGatewayEndpoint && Object.keys(attributes).length > 0) {
      try {
        await updateContactAttributes({apiGatewayEndpoint, contactId: this.contactId, attributes});
      } catch (e) {
        this.logger && this.logger.error("Failed to sync authenticated customer attributes.", e);
      }
    }

    this._sendSilentMessageToBot(AUTH_POLLING_SILENT_MESSAGE, this._silentMessageLockKey("auth_login"));
  }

  // Sent straight through the client, deliberately bypassing
  // addOutgoingMessage()'s normal transcript-adding path entirely - the
  // customer must never see this in their own transcript, it exists purely
  // to tell the bot/VA the login just happened.
  //
  // `lockKey`, when provided, is claimed via _claimSilentMessageSendLock
  // first - the actual client.sendMessage call only happens if this tab
  // wins that claim. Every call site passes one (see
  // SILENT_MESSAGE_LOCK_PREFIX above for why); it's optional only so a
  // future one-off send isn't forced to invent a key it doesn't need.
  _sendSilentMessageToBot(text, lockKey) {
    const send = () => {
      this.logger && this.logger.info(`[SilentMessage] Sending to bot: "${text}"`);
      console.log(`[SilentMessage] Sending to bot: "${text}"`);
      this.client.sendMessage({data: text, type: ContentType.MESSAGE_CONTENT_TYPE.TEXT_PLAIN})
        .catch((e) => {
          this.logger && this.logger.error("Failed to send silent message to bot.", e);
        });
    };
    if (!lockKey) {
      send();
      return;
    }
    this._claimSilentMessageSendLock(lockKey, send);
  }

  // Builds a lock key scoped to this contact - callers append their own
  // per-occurrence suffix (see each call site's own comment for whether
  // that needs to be unique per send or is safe to reuse for the whole
  // session).
  _silentMessageLockKey(suffix) {
    return `${SILENT_MESSAGE_LOCK_PREFIX}${this.contactId}_${suffix}`;
  }

  // "Last writer wins": every open tab that reaches this writes its own
  // claim into localStorage immediately (synchronous, so whichever tab's
  // timer/poll actually runs last here simply overwrites every earlier
  // tab's claim), then waits SILENT_MESSAGE_LOCK_SETTLE_MS and checks
  // whether ITS OWN claim is still the value stored - if some other tab
  // claimed after it, this tab's claim has already been overwritten, so
  // it quietly skips `onWin` rather than risk the bot replying twice. The
  // key is removed by whichever tab wins, so it never lingers once this
  // occurrence is resolved.
  _claimSilentMessageSendLock(lockKey, onWin) {
    let claimId;
    try {
      claimId = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
      window.localStorage.setItem(lockKey, claimId);
    } catch (e) {
      // localStorage unavailable (private browsing, disabled storage, ...)
      // - fail open so the message still gets sent at least once.
      onWin();
      return;
    }
    setTimeout(() => {
      let current = claimId;
      try {
        current = window.localStorage.getItem(lockKey);
        window.localStorage.removeItem(lockKey);
      } catch (e) {
        // ignore - fail open below with the last known value
      }
      if (current === claimId) {
        onWin();
      }
    }, SILENT_MESSAGE_LOCK_SETTLE_MS);
  }

  // See _sendSilentMessageToBot above. Suppresses a message that is BOTH a
  // genuine roundtrip of this exact participant's own send (so a real
  // agent/bot message that happens to contain the same text is never
  // affected) AND an exact match for one of the fixed, internal-only
  // control strings in KNOWN_SILENT_MESSAGE_TEXTS - every call site of
  // _sendSilentMessageToBot only ever sends one of those three.
  //
  // Deliberately matches on TEXT alone, not a per-send "pending" record
  // tied to THIS tab's own call - every open tab independently resumes the
  // same session and reacts to the same incoming marker (e.g.
  // AUTH_PROMPT_TIMER_TRIGGER_KEY), so more than one tab can end up
  // sending the exact same silent text within the same window. Connect
  // echoes every participant message to every open connection watching
  // this contact, including other tabs' - a per-tab pending count could
  // only ever suppress the echo of ITS OWN send, leaving every OTHER open
  // tab's independent send showing up as a real, visible message in this
  // one.
  //
  // Shared by two call sites for two different situations: _handleIncoming
  // Data uses it for a message arriving LIVE over the websocket in THIS
  // page load; _loadTranscript uses it for an item pulled from transcript
  // HISTORY via the server instead - e.g. one sent in a PREVIOUS page
  // load, which _handleIncomingData never sees at all. Both need the exact
  // same text-based recognition for the exact same reason.
  _isKnownSilentMessage(rawData, item) {
    if (!this._isRoundtripMessage(rawData)) {
      return false;
    }
    if (!item || !item.content || typeof item.content.data !== "string") {
      return false;
    }
    return KNOWN_SILENT_MESSAGE_TEXTS.indexOf(item.content.data) !== -1;
  }

  async _describeAndProcessView(item) {
    const viewDetails = JSON.parse(item.content.data);
    if (viewDetails.templateType !== InteractiveMessageType.VIEW_RESOURCE) {
      return;
    }
    let newParsedView = {};
    const ViewResourceInputData = modelUtils.createViewMessageData(viewDetails.data);
    try {
      const describeViewResponse = await this.describeView({viewToken: ViewResourceInputData.viewToken});
      const newView = describeViewResponse ? describeViewResponse.data.View : {};
      const Template = JSON.parse(newView.Content.Template);
      const InputSchema = JSON.parse(newView.Content.InputSchema);
      newParsedView = {
        ...newView,
        Content: {
          Actions: newView.Content.Actions,
          Template,
          InputSchema,
        },
        InputData: ViewResourceInputData.viewInputData
      };
    } catch (err) {
      newParsedView = {
        Content: {InputSchema: {}, Template: {} },
        ErrorType: 'INVALID_VIEW_ID',
        InputData: ViewResourceInputData.viewInputData
      };
      this.logger && this.logger.warn("ERROR", err, ViewResourceInputData.viewId, ViewResourceInputData.viewInputData);
    }
    viewDetails.data.content = newParsedView;
    item.content.data = JSON.stringify(viewDetails);
  }


  _handleMessageReceipt(messageReceiptType, dataInput) {
    var messageReceiptData = dataInput.data;
    var messageId = messageReceiptData.MessageMetadata.MessageId;
    var oldItemInTranscript = this._findItemInTranscriptUsingMessageId(messageId);

    if (oldItemInTranscript === -1) {
      this.logger && this.logger.debug(`Message with messageId:${messageId} not found in transcript`);
      return;
    }
    const {sentTime} = oldItemInTranscript.transportDetails;
    this._handleMessageReceiptLatencyMetric(messageReceiptType, dataInput, sentTime);
    var newItem = modelUtils.createIncomingTranscriptReceiptItem(this.thisParticipant, oldItemInTranscript, messageReceiptData, messageReceiptType);
    this._replaceItemInTranscript(oldItemInTranscript, newItem, messageReceiptType);
  }

  _handleMessageReceiptLatencyMetric(messageReceiptType, dataInput, sentTime) {
    const {
      chatDetails: {participantId},
      data: {
        MessageMetadata: {Receipts},
      },
    } = dataInput;
    if (Receipts.length > 0) {
      const receipt = this._findReceipt(Receipts, participantId);
      if (receipt) {
        const {DeliveredTimestamp, ReadTimestamp} = receipt;
        const timeDifference = messageReceiptType === "read" ? getTimeFromTimeStamp(ReadTimestamp) - sentTime * 1000 : getTimeFromTimeStamp(DeliveredTimestamp) - sentTime * 1000;
        this.logger && this.logger.info(messageReceiptType, timeDifference);
      }
    }
  }

  _findReceipt(receipts, participantId) {
    return receipts.find((receipt) => receipt.RecipientParticipantId !== participantId);
  }

  _failMessage(message) {
    // Failed messages are going to be inserted into the transcript with a fake timestamp
    // that is 1ms higher than the timestamp of the last existing message or 0 if no such
    // message exists.
    const sentTime = this.transcript.length > 0 ? this.transcript[this.transcript.length - 1].transportDetails.sentTime + 0.001 : 0;
    this._replaceItemInTranscript(message, modelUtils.createFailedItem(message, sentTime));
  }

  _isRoundTripSystemEvent(item) {
    return SYSTEM_EVENTS.indexOf(item.contentType) !== -1 && this.thisParticipant.participantId === item.participantId;
  }

  _addItemsToTranscript(items) {
    let self = this;

    if (items.length === 0) {
      return;
    }

    items = items.filter((item) => !this._isRoundTripSystemEvent(item));

    const newItemMap = items.reduce((acc, item) => ({...acc, [item.id]: item}), {});

    let newTranscript = this.transcript.filter((item) => newItemMap[item.id] === undefined);
    self._removePreviousInteractiveMessage(newTranscript, items);
    newTranscript.push(...items);
    newTranscript.sort((a, b) => {
      const isASending = a.transportDetails.status === Status.Sending;
      const isBSending = b.transportDetails.status === Status.Sending;
      if ((isASending && !isBSending) || (!isASending && isBSending)) {
        return isASending ? 1 : -1;
      }
      return a.transportDetails.sentTime - b.transportDetails.sentTime;
    });

    newTranscript.forEach(function (item) {
      if (item.transportDetails.direction === Direction.Incoming) {
        item = self.incomingItemDecorator(item);
      } else {
        item = self.outgoingItemDecorator(item);
      }
      item.lastReadReceipt = false;
      item.lastDeliveredReceipt = false;
    });

    //add Read/Delivered only to the last messageId
    const lastReadMessageIdx = this._findLastMessageReceiptInTranscript("read", newTranscript);
    const lastDeliveredMessageIdx = this._findLastMessageReceiptInTranscript("delivered", newTranscript);

    const lastIncomingMessageIdx = this._findLastMessageInTranscript(Direction.Incoming, newTranscript);
    const lastOutgoingMessageIdx = this._findLastMessageInTranscript(Direction.Outgoing, newTranscript);

    //Corner case: lastMessage is not read and Customer typed a new message
    //so we need to explicitly fire readReceipt for the last received/incoming message.
    //Note: ChatJS has a mapper and prevents duplicate event if its already fired!
    if (lastIncomingMessageIdx !== -1 && lastOutgoingMessageIdx > lastIncomingMessageIdx) {
      const {type, id} = newTranscript[lastIncomingMessageIdx];
      this.sendReadReceipt(id, type === ATTACHMENT_MESSAGE ? {disableThrottle: true} : {});
    }

    if (lastReadMessageIdx !== -1) {
      newTranscript[lastReadMessageIdx].lastReadReceipt = true;
    }
    //Read has higher priority - only show Read message
    if (lastDeliveredMessageIdx !== -1 && lastReadMessageIdx < lastDeliveredMessageIdx) {
      newTranscript[lastDeliveredMessageIdx].lastDeliveredReceipt = true;
    }

    // remove any view messages that are not the latest message
    newTranscript = newTranscript.filter((item, idx) => {
      return (idx === lastIncomingMessageIdx && lastOutgoingMessageIdx <= lastIncomingMessageIdx) || !(modelUtils.isViewMessage(item) &&
        item.content.type === ContentType.MESSAGE_CONTENT_TYPE.INTERACTIVE_MESSAGE)
    });

    this._updateTranscript(newTranscript);
  }

  _removePreviousInteractiveMessage(oldTranscript, newTranscript) {
    try {
      const newInteractiveMessage = newTranscript.find((message) => {
        const contentType = message.content.type;
        return contentType === ContentType.MESSAGE_CONTENT_TYPE.INTERACTIVE_MESSAGE && !modelUtils.isViewMessage(message);
      })
      if(newInteractiveMessage) {
        const content = JSON.parse(newInteractiveMessage.content.data);
        const referenceId = content.data.content.referenceId;
        // FIX for StackedMenu template parent message getting disappaer.
        // Only proceed when referenceId is a real, non-empty value. undefined fix..
        if (!referenceId) return;
        const previousInteractiveMsgIndex = oldTranscript.findIndex((oldMessage) => {
          if(oldMessage.participantRole === 'SYSTEM' && isJson(oldMessage.content.data)) {
            const newMessageContent = JSON.parse(oldMessage.content.data);
            if(referenceId === newMessageContent.data.content.referenceId) {
              return true;
            }
          }
          return false;
        })
        if(previousInteractiveMsgIndex !== -1) {
          oldTranscript.splice(previousInteractiveMsgIndex, 1);
        }
      }
    } catch (error) {
      this.logger && this.logger.error("Remove previous interactive message error: ", error);
    }
    
  }

  _replaceItemInTranscript(oldItem, newItem) {
    const idx = this.transcript.indexOf(oldItem);
    if (idx > -1) {
      this.transcript.splice(idx, 1);
    }
    this._addItemsToTranscript([newItem]);
  }

  _findItemInTranscriptUsingMessageId(messageId) {
    const index = this.transcript.findIndex((transcript) => transcript.id === messageId);
    if (index !== -1) {
      return this.transcript[index];
    }
    return -1;
  }

  _findLastMessageReceiptInTranscript(messageReceiptType, transcript) {
    const size = transcript.length - 1;
    let lastReceiptIdx = -1;
    for (let index = size; index >= 0; index--) {
      const transportDetails = transcript[index].transportDetails;
      if (transportDetails && transportDetails.direction === Direction.Outgoing && transportDetails.messageReceiptType === messageReceiptType) {
        lastReceiptIdx = index;
        break;
      }
    }
    return lastReceiptIdx;
  }

  _findLastMessageInTranscript(direction, transcript) {
    const size = transcript.length - 1;
    let lastReceiptIdx = -1;
    for (let index = size; index >= 0; index--) {
      const transportDetails = transcript[index].transportDetails;

      if (transportDetails && transportDetails.direction === direction) {
        lastReceiptIdx = index;
        break;
      }
    }
    return lastReceiptIdx;
  }

  _isRoundtripMessage(item) {
    return this.thisParticipant.participantId === item.ParticipantId;
  }

  /** called when transcript has chat ended message */
  // Deliberately triggers ONLY "chat-disconnected", never "chat-closed" -
  // this is what this ChatJS onEnded callback reaches, i.e. the chat ending
  // for any reason OTHER than the customer's own "End chat" button
  // (agent-side end, contact expiry, etc.). launcher.js's
  // wireChatEndCleanup only calls closePanel() from its onChatClose
  // handler ("chat-closed"), never from onChatDisconnected
  // ("chat-disconnected") - so per the product requirement that the panel
  // must stay exactly as it was (open/minimized) on any agent/server-side
  // disconnect, do NOT add a "chat-closed" trigger here. Only endChat()
  // (the customer's own explicit end-chat action) should ever trigger
  // both together.
  _handleEndedEvent() {
    this._stopAuthPolling();
    this._clearAuthPromptTimer();
    this._clearInactivityTimer();
    this._clearGlobalTimers();
    this._clearNuc04Timers();
    this._clearNuc05Timers();
    this._clearUploadWaitTimers();
    this._updateContactStatus(CONTACT_STATUS.ENDED);
    this._triggerEvent("chat-disconnected");
    Eventbus.trigger('agentEndChat', {});
  }

  async _handleAuthenticationInitiated(data) {
    var eventDetails = data.data,
        identityProvider = this.customizationParams.authenticationIdentityProvider,
        content = {}, 
        authenticationUrl = '', 
        sessionId = '',
        item,
        getAuthenticationUrlResponse;
    try {
      content = JSON.parse(eventDetails.Content || '{}');
    } catch (error) {
        console.error("Invalid JSON content", error);
    }
    sessionId = content.SessionId;
    item = modelUtils.createItemFromIncoming(eventDetails);
    if (item) {
      try {
        getAuthenticationUrlResponse = await this.getAuthenticationUrl(sessionId);
        authenticationUrl = getAuthenticationUrlResponse.data.AuthenticationUrl
      }
      catch (error) {
        console.error("Unable to get sign in URL", error)
      }
      item.authenticationUrl = authenticationUrl;
      if(identityProvider){
        item.authenticationUrl += `&identity_provider=${identityProvider}`;
      }
      this._shouldAddToTranscript(item) && this._addItemsToTranscript([item]);
    }
  }

  async _handleAuthenticationLifecycleEvent(data) {
    var eventDetails = data.data;
    var item = modelUtils.createItemFromIncoming(eventDetails);
    if (item) {
      Eventbus.trigger('authenticationComplete', {});
      this._shouldAddToTranscript(item) && this._addItemsToTranscript([item]);
    }
  }

  // TYPING PARTICIPANTS
  //
  // Real-time lifecycle of the "participant is composing" bubble
  // (rendered by ChatMessage.js's ParticipantTyping):
  //  1. Each onTyping event received from the other side re-arms a fresh
  //     12s timer for that participant (below) - the SDK doesn't send an
  //     explicit "stopped typing" event, so this timer is the only thing
  //     that clears a stale indicator if the other participant goes idle,
  //     closes their tab, or drops connection mid-type.
  //  2. If another onTyping event for the same participant arrives before
  //     the timer fires, the old timer is cleared and replaced - so the
  //     bubble stays visible continuously while they keep typing, instead
  //     of flickering off every 12s.
  //  3. The instant a real PARTICIPANT_MESSAGE lands in the transcript
  //     (_updateTypingParticipantsUsingIncoming, called from
  //     _handleIncomingData), the typing bubble is removed - this is what
  //     makes the indicator get replaced by the actual message bubble.

  _handleTypingEvent(dataInput) {
    var data = dataInput.data;
    if (this._isRoundtripMessage(data)) {
      return;
    }
    var incomingTypingParticipant = modelUtils.createTypingParticipant(data, this.thisParticipant.participantId);
    incomingTypingParticipant.callback = setTimeout(() => {
      this._removeTypingParticipant(incomingTypingParticipant.participantId);
    }, 12 * 1000);
    var newTypingParticipants = [];
    for (var i = 0; i < this.typingParticipants.length; i++) {
      var existingParticipantTyping = this.typingParticipants[i];
      if (existingParticipantTyping.participantId === incomingTypingParticipant.participantId) {
        clearTimeout(existingParticipantTyping.callback);
      } else {
        newTypingParticipants.push(existingParticipantTyping);
      }
    }
    newTypingParticipants.push(incomingTypingParticipant);
    this._updateTypingParticipants(newTypingParticipants);
    console.log("this.typingParticipants");
    console.log(this.typingParticipants);
  }

  _updateTypingParticipantsUsingIncoming(item) {
    if (item.type === PARTICIPANT_MESSAGE) {
      this._removeTypingParticipant(item.participantId);
    }
  }

  // NOTE: despite taking a participantId, this clears the ENTIRE typing
  // list (not just that participant) - in today's 1:1 chat model there's
  // only ever one other typing participant at a time, so this has been
  // equivalent in practice to a per-participant removal. Revisit if this
  // widget ever supports multi-party chat.
  _removeTypingParticipant(participantId) {
    //this.typingParticipants = this.typingParticipants.filter(
    //  tp => tp.participantDetails.participantId !== participantId
    //);
    this._updateTypingParticipants([]);
  }

  // The message of clicking "Show more" or "Previous options" in interactive message should not add to transcript
  _shouldAddToTranscript(message) {
    try {
      if (message.content && message.content.data && !modelUtils.isViewMessage(message)) {
        const str = message.content.data;
        if(isJson(str)) {
          const {data} = JSON.parse(str);
          if(data.actionName) {
            return false;
          }
        }
      }
      return true;
    } catch (err) {
      console.warn("error while evaluating ChatSession:_shouldAddToTranscript", err);
      return true;
    }
    
  }
}

export default ChatSession;
