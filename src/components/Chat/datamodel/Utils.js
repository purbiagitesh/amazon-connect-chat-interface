import {
  Status,
  Direction,
  ItemDetails,
  TransportDetails,
  ContentType,
  PARTICIPANT_TYPES,
  PARTICIPANT_MESSAGE,
  ATTACHMENT_MESSAGE,
  InteractiveMessageType,
  AttachmentStatus,
} from "./Model";
import { safeParseInteractiveMessageJSON } from "../../../utils/helper";

function isRecognizedEvent(eventName) {
  var values = Object.values(ContentType.EVENT_CONTENT_TYPE);
  for (var index = 0; index < values.length; index++) {
    if (values[index] === eventName) {
      return true;
    }
  }
  return false;
}

function getContent(item) {
  var content = {};
  content.data = item.Content;
  content.type = item.ContentType;
  return content;
}

function createItemFromIncoming(item, thisParticipant) {
  var transcriptItem = new ItemDetails();
  var transportDetails = new TransportDetails();
  transcriptItem.id = item.Id;
  transcriptItem.type = item.Type;
  transcriptItem.content = getContent(item);
  transcriptItem.displayName = item.DisplayName;
  transcriptItem.participantId = item.ParticipantId;
  transcriptItem.participantRole = item.ParticipantRole;
  transportDetails.direction = 
      item.ParticipantRole === PARTICIPANT_TYPES.CUSTOMER
        ? Direction.Outgoing
        : Direction.Incoming;
  transportDetails.sentTime = 
    new Date(item.AbsoluteTime).getTime() / 1000;
  transportDetails.status = Status.SendSuccess;
  if (item.MessageMetadata && Array.isArray(item.MessageMetadata.Receipts) && item.MessageMetadata.Receipts.length > 0) {
    const receipt = item.MessageMetadata.Receipts.find(receipt => receipt.RecipientParticipantId !== transcriptItem.participantId) || {};
    transportDetails.messageReceiptType =  receipt.ReadTimestamp ? "read" : (receipt.DeliveredTimestamp ? "delivered" : "");
  }
  if (item.MessageMetadata && item.MessageMetadata.MessageCompleted !== null && item.MessageMetadata.MessageCompleted !== undefined) {
    transcriptItem.messageCompleted = item.MessageMetadata.MessageCompleted;
  }
  transcriptItem.transportDetails = transportDetails;
  transcriptItem.version = 0;
  transcriptItem.Attachments = item.Attachments;
  transcriptItem.isOldConversation = !!item.RelatedContactid;
  return transcriptItem;
}

function createTranscriptItemFromSuccessResponse(oldTranscriptItem, response) {
  const newTranscriptItem = new ItemDetails();
  Object.assign(newTranscriptItem, oldTranscriptItem);

  if(response.data && response.data.Id){
    newTranscriptItem.id = response.data.Id;
  }

  newTranscriptItem.transportDetails = {
    ...oldTranscriptItem.transportDetails,
    status: Status.SendSuccess,
    sentTime: new Date(response.data.AbsoluteTime || Date.now()).getTime() / 1000
  };
  return newTranscriptItem;
}

function createOutgoingTranscriptItem(type, content, participant){
  const transcriptItem = new ItemDetails();
  const transportDetails = {};
  transcriptItem.type = type;
  transcriptItem.content = content;
  transcriptItem.participantId = participant.participantId;
  transcriptItem.participantRole = PARTICIPANT_TYPES.CUSTOMER;
  transcriptItem.displayName = participant.displayName;
  transportDetails.status = Status.Sending;
  transportDetails.direction = Direction.Outgoing;
  transportDetails.sentTime = _timestampNow();
  transcriptItem.transportDetails = transportDetails;
  transcriptItem.id = _generateLocalId();
  transcriptItem.version = 0;
  return transcriptItem;
}

function createFailedItem(item, sentTime) {
  const clonedItem = new ItemDetails(item);
  clonedItem.transportDetails.status = Status.SendFailed;
  clonedItem.transportDetails.sentTime = sentTime;
  clonedItem.version = clonedItem.version + 1;
  return clonedItem;
}

function _generateLocalId() {
  var dt = new Date().getTime();
  var uuid = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function(
    c
  ) {
    var r = (dt + Math.random() * 16) % 16 | 0;
    dt = Math.floor(dt / 16);
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
  return uuid;
}

function _timestampNow() {
  var date = new Date();
  var timestamp = date.getTime();
  return timestamp / 1000;
}

function createTypingParticipant(typingDataItem, thisParticipantId) {
  var participantTypingDetails = {};
  participantTypingDetails.participantId = typingDataItem.ParticipantId;
  participantTypingDetails.displayName = typingDataItem.DisplayName;
  var direction =
    thisParticipantId === typingDataItem.ParticipantId
      ? Direction.Outgoing
      : Direction.Incoming;
  participantTypingDetails.direction = direction;
  return participantTypingDetails;
}

function isAttachmentContentType(contentType) {
  return contentType && Object.values(ContentType.ATTACHMENT_CONTENT_TYPE).includes(contentType.toLowerCase());
}

// The real attachment metadata (AttachmentId/ContentType/Status/AttachmentName)
// only exists once the item has round-tripped through the transcript API -
// a just-sent (not yet echoed back) outgoing attachment only has the raw
// File object on .content, so fall back to that file's own name/type.
function getAttachmentContentAndType(itemDetails) {
  if (itemDetails.Attachments && itemDetails.Attachments.length > 0) {
    const content = itemDetails.Attachments[0];
    return {content, contentType: content.ContentType};
  }
  return {
    content: {AttachmentName: itemDetails.content && itemDetails.content.name},
    contentType: itemDetails.content && itemDetails.content.type,
  };
}

// Only an outgoing (customer-sent) image/video attachment is grouped into
// the multi-image grid bubble (see ChatTranscriptor) - incoming attachments
// keep their existing one-bubble-per-attachment treatment so per-message
// read-receipt tracking (which keys off the single rendered item's id) is
// unaffected.
function isMediaAttachmentItem(itemDetails) {
  if (itemDetails.type !== ATTACHMENT_MESSAGE) {
    return false;
  }
  if (!itemDetails.transportDetails || itemDetails.transportDetails.direction !== Direction.Outgoing) {
    return false;
  }
  const {contentType} = getAttachmentContentAndType(itemDetails);
  return !!contentType && (contentType.startsWith("image/") || contentType.startsWith("video/"));
}

// An outgoing (customer-sent) attachment the server rejected on
// content-guideline / moderation grounds - its Attachments[0].Status is
// REJECTED, which ChatMessage surfaces to the customer as the "upload has
// been blocked" guidance (see AttachmentStatus.REJECTED branch there).
function isRejectedAttachmentMessage(itemDetails) {
  if (!itemDetails || itemDetails.type !== ATTACHMENT_MESSAGE) {
    return false;
  }
  if (!itemDetails.transportDetails || itemDetails.transportDetails.direction !== Direction.Outgoing) {
    return false;
  }
  const attachment = itemDetails.Attachments && itemDetails.Attachments[0];
  return !!attachment && attachment.Status === AttachmentStatus.REJECTED;
}

// Outgoing attachments sent within this many seconds of each other came from
// the same composer send (one multi-file selection) and count as ONE upload
// attempt - mirrors ChatTranscriptor's MEDIA_ATTACHMENT_GROUP_MAX_GAP_SECONDS,
// which renders them as one bubble with one rejection notice.
const ATTACHMENT_SEND_MAX_GAP_SECONDS = 10;

function isOutgoingAttachmentItem(item) {
  return !!item &&
    item.type === ATTACHMENT_MESSAGE &&
    !!item.transportDetails &&
    item.transportDetails.direction === Direction.Outgoing;
}

function isSameAttachmentSend(earlierItem, laterItem) {
  const earlier = earlierItem.transportDetails.sentTime;
  const later = laterItem.transportDetails.sentTime;
  if (typeof earlier !== "number" || typeof later !== "number" || isNaN(earlier) || isNaN(later)) {
    return true;
  }
  return Math.abs(later - earlier) <= ATTACHMENT_SEND_MAX_GAP_SECONDS;
}

// Walks the transcript's outgoing upload attempts (see
// ATTACHMENT_SEND_MAX_GAP_SECONDS) and reports:
// - newestAttemptRejected: the customer's latest upload attempt was blocked.
// - lockedOut: the customer's initial upload plus maxReuploadAttempts
//   re-uploads were ALL blocked in a row, so uploading is closed and the
//   chat moves on to the NUC05 Follow Up Flow (see ChatSession's
//   _checkForAttachmentRejectionLimit). A compliant upload resets the run.
//   A later bot step that explicitly asks for a file again (EnableFileUpload
//   modality or attachmentExpected) lifts the lockout and starts a fresh run.
// - lockoutAttemptId: stable id (first item) of the attempt that caused the
//   current lockout, null when not locked out.
function getAttachmentRejectionState(transcript, maxReuploadAttempts) {
  const state = {newestAttemptRejected: false, lockedOut: false, lockoutAttemptId: null};
  if (!Array.isArray(transcript)) {
    return state;
  }
  let consecutiveRejections = 0;
  let attempt = null;
  const closeAttempt = () => {
    if (!attempt) {
      return;
    }
    state.newestAttemptRejected = attempt.rejected;
    if (!attempt.rejected) {
      consecutiveRejections = 0;
    } else if (++consecutiveRejections > maxReuploadAttempts) {
      state.lockedOut = true;
      state.lockoutAttemptId = attempt.firstItem.id;
      consecutiveRejections = 0;
    }
    attempt = null;
  };
  for (let i = 0; i < transcript.length; i++) {
    const item = transcript[i];
    if (!item) {
      continue;
    }
    if (isOutgoingAttachmentItem(item)) {
      if (attempt && !isSameAttachmentSend(attempt.lastItem, item)) {
        closeAttempt();
      }
      if (!attempt) {
        attempt = {firstItem: item, lastItem: item, rejected: false};
      }
      attempt.lastItem = item;
      attempt.rejected = attempt.rejected || isRejectedAttachmentMessage(item);
      continue;
    }
    closeAttempt();
    if (state.lockedOut && (isAttachmentExpectedMessage(item) || isEnableFileUploadIconMessage(item))) {
      state.lockedOut = false;
      state.lockoutAttemptId = null;
    }
  }
  closeAttempt();
  return state;
}

// Decides whether the composer should keep the paperclip open for another
// try after a rejected upload. Returns true while the newest upload attempt
// was a rejection AND the customer still has re-upload attempts left (see
// getAttachmentRejectionState). A later compliant upload closes this again
// on its own; burning through the allowed re-attempts keeps it closed. A
// no-op (returns false) for any transcript with no rejected attachment, so
// existing attachment behaviour is unchanged.
function shouldAllowAttachmentReupload(transcript, maxReuploadAttempts) {
  const state = getAttachmentRejectionState(transcript, maxReuploadAttempts);
  return state.newestAttemptRejected && !state.lockedOut;
}

function createIncomingTranscriptReceiptItem(thisParticipant, oldItemInTranscript, messageReceiptData, messageReceiptType) {
  const newTranscriptItem = new ItemDetails();
  Object.assign(newTranscriptItem, oldItemInTranscript);

  newTranscriptItem.transportDetails = {
    ...oldItemInTranscript.transportDetails,
    messageReceiptType: oldItemInTranscript.transportDetails.messageReceiptType === "read" ? "read" : messageReceiptType,
  };
  return newTranscriptItem;
}

function isTypeMessageOrAttachment(type) {
  return (type === PARTICIPANT_MESSAGE || type === ATTACHMENT_MESSAGE);
}

function isParticipantAgentOrCustomer(participantRole) {
  return (participantRole === PARTICIPANT_TYPES.CUSTOMER || participantRole === PARTICIPANT_TYPES.AGENT);
}

/**
 * A utility function to parse depth of 1 fields in the partially parsed view input data.
 *
 * @param {ViewInputData} parsedViewInputData - the partially parsed view input data
 * @returns {ViewInputData} the fully parsed view input data
 */
function fullyParseViewInputData(parsedViewInputData) {
  let fullyParsedViewInputData = {};
  Object.entries(parsedViewInputData).forEach(([key, value]) => {
    /**
     * There are two valid cases here: value is a string or an object.
     * In the cases that it is an object or an unparsable string, JSON.parse will throw.
     * In those cases, we will let the renderer see the raw value and determine whether it's the right format.
     * If it is in fact a valid stringified object, we will pass the parsed object to the renderer.
     */
    try {
      fullyParsedViewInputData[key] = JSON.parse(value);
    } catch (e) {
      fullyParsedViewInputData[key] = value;
    }
  });
  return fullyParsedViewInputData;
}

function createViewMessageData(data) {
  try {
    let parsedViewInputData = typeof data.content.viewData === "string" ? JSON.parse(data.content.viewData) : data.content.viewData;
    const outputViewData = {
      viewId: data.content.viewId,
      viewToken: data.content.viewToken,
      viewInputData: fullyParseViewInputData(parsedViewInputData)
    }
    return outputViewData;
  } catch (err) {
    console.warn("ERROR", err, data);
  }
}

function isViewMessage(message) {
  try {
    return message.content && message.content.data &&
      JSON.parse(message.content.data).templateType === InteractiveMessageType.VIEW_RESOURCE &&
      (
        message.content.type === ContentType.MESSAGE_CONTENT_TYPE.INTERACTIVE_MESSAGE ||
        message.content.type === ContentType.MESSAGE_CONTENT_TYPE.INTERACTIVE_RESPONSE
      );
  } catch (e) {
    return false;
  }
}

// Templates whose CTA buttons should lock the composer's free-text input.
// Only templates that guarantee a response (i.e. the user MUST click a button
// to continue) are included. Templates with external hyperlinks (ListPicker,
// Panel) or open-ended forms (ViewResource, TimePicker) are excluded — those
// don't guarantee a reply ever comes back, which would leave the composer
// stuck disabled.
const COMPOSER_LOCKING_TEMPLATE_TYPES = new Set([
  InteractiveMessageType.QUICK_REPLY,
  InteractiveMessageType.CAROUSEL,
  InteractiveMessageType.ORDER_CAROUSEL,
  InteractiveMessageType.CASE_CAROUSEL,
  InteractiveMessageType.LIST_CONFIRMATION,
  InteractiveMessageType.LIST_SELECTION,
  InteractiveMessageType.LIST_SELECTION_STEPPER,
  InteractiveMessageType.SINGLE_PRODUCT,
  InteractiveMessageType.PRODUCT_SELECTOR,
  InteractiveMessageType.SHADE_SELECTOR,
  InteractiveMessageType.RESHIP_CASE_CREATION,
]);

// Agentic CX OrderMenu / CaseMenu arrive as a MultiPart (text + carousel) that
// is only split into separate bubbles at render time, so the carousel inside
// must be detected here for the composer to lock.
const MULTI_PART_COMPOSER_LOCKING_TYPES = new Set([
  InteractiveMessageType.ORDER_CAROUSEL,
  InteractiveMessageType.CASE_CAROUSEL,
]);
function isMultiPartWithLockingElement(parsed) {
  const elements = parsed.data && parsed.data.content && parsed.data.content.elements;
  return Array.isArray(elements) &&
    elements.some((element) => element && MULTI_PART_COMPOSER_LOCKING_TYPES.has(element.templateType));
}
// Returns true when the latest transcript item is a selection-UI interactive
// message whose CTA buttons are the only way to respond — locking free-text
// input until the customer clicks one (or a new bot message arrives).
// Uses safeParseInteractiveMessageJSON so TouchpointModality payloads from
// Agentic CX designer are normalized before the template-type check, matching
// how ChatMessage.js renders them.
function isPendingComposerLockMessage(message) {
  try {
    if (!message.content || typeof message.content.data !== "string") {
      return false;
    }
    const parsed = safeParseInteractiveMessageJSON(message.content.data);
    if (!parsed) {
      return false;
    }
    const isLockingTemplate = COMPOSER_LOCKING_TEMPLATE_TYPES.has(parsed.templateType) ||
      (parsed.templateType === InteractiveMessageType.MULTI_PART && isMultiPartWithLockingElement(parsed));
    if (!isLockingTemplate) {
      return false;
    }
    return (
      message.content.type === ContentType.MESSAGE_CONTENT_TYPE.INTERACTIVE_MESSAGE ||
      (typeof parsed.data === "object" && parsed.data !== null &&
        typeof parsed.data.content === "object" && parsed.data.content !== null)
    );
  } catch (e) {
    return false;
  }
}

// The paperclip icon stays hidden until the bot's current step explicitly
// asks for a file - set via `attachmentExpected: true` alongside the
// existing title/elements fields in the interactive message's `content`
// object (data.content), the same envelope used by QuickReply/Panel/etc.
// Works for any templateType (a step can ask for a file alongside buttons,
// or on its own), and for both a native Lex-sent interactive message and the
// same JSON sent as text/plain by a custom-bot Lambda.
function isAttachmentExpectedMessage(message) {
  try {
    if (!message.content || typeof message.content.data !== "string") {
      return false;
    }
    const parsed = JSON.parse(message.content.data);
    const isInteractiveShaped =
      message.content.type === ContentType.MESSAGE_CONTENT_TYPE.INTERACTIVE_MESSAGE ||
      (typeof parsed.data === "object" && parsed.data !== null &&
        typeof parsed.data.content === "object" && parsed.data.content !== null);
    return isInteractiveShaped && parsed.data.content.attachmentExpected === true;
  } catch (e) {
    return false;
  }
}

// Returns true once ANY message in the transcript is an EnableFileUpload modality,
// keeping the attach icon visible for the rest of the session after the ACXD triggers it.
// Scans the full transcript so the icon persists even after the customer sends a reply
// (which pushes a new item to the top, moving EnableFileUpload off the latest position).
function hasEnableFileUploadIconMessage(transcript) {
  if (!Array.isArray(transcript)) return false;
  return transcript.some(isEnableFileUploadIconMessage);
}

function isEnableFileUploadIconMessage(item) {
  try {
    if (!item || !item.content || typeof item.content.data !== "string") return false;
    const parsed = JSON.parse(item.content.data);
    if (!parsed || parsed.templateType !== "TouchpointModality") return false;
    const modalities =
      parsed.data &&
      parsed.data.content &&
      parsed.data.content.modalityPayload &&
      parsed.data.content.modalityPayload.modalities;
    if (!modalities || typeof modalities !== "object") return false;
    return Object.keys(modalities).some((key) => key.split("/")[0] === "EnableFileUpload");
  } catch (e) {
    return false;
  }
}
//Simple escaltion modality parsing--
function isSimpleEscalationMessage(item) {
  try {
    if (!item || !item.content || typeof item.content.data !== "string") return false;
    const parsed = JSON.parse(item.content.data);
    if (!parsed || parsed.templateType !== "TouchpointModality") return false;
    const modalities =
      parsed.data &&
      parsed.data.content &&
      parsed.data.content.modalityPayload &&
      parsed.data.content.modalityPayload.modalities;
    if (!modalities || typeof modalities !== "object") return false;
    return Object.keys(modalities).some((key) => key.split("/")[0] === "SimpleEscalation");
  } catch (e) {
    return false;
  }
}
//Feedback modality parsing--
function isFeedbackChatMessage(item) {
  try {
    if (!item || !item.content || typeof item.content.data !== "string") return false;
    const parsed = JSON.parse(item.content.data);
    if (!parsed || parsed.templateType !== "TouchpointModality") return false;
    const modalities =
      parsed.data &&
      parsed.data.content &&
      parsed.data.content.modalityPayload &&
      parsed.data.content.modalityPayload.modalities;
    if (!modalities || typeof modalities !== "object") return false;
    return Object.keys(modalities).some((key) => key.split("/")[0] === "FeedbackChat");
  } catch (e) {
    return false;
  }
}

function createLocalIncomingNotice(text, refItem) {
  const lastSentTime =
    refItem && refItem.transportDetails && typeof refItem.transportDetails.sentTime === "number"
      ? refItem.transportDetails.sentTime
      : 0;
  return {
    id: `local-notice-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    type: PARTICIPANT_MESSAGE,
    version: 0,
    content: {
      type: ContentType.MESSAGE_CONTENT_TYPE.TEXT_PLAIN,
      data: text,
    },
    participantRole: "BOT",
    displayName: "BOT",
    participantId: "local-notice",
    transportDetails: {
      direction: Direction.Incoming,
      sentTime: Math.max(Date.now() / 1000, lastSentTime + 0.001),
      status: Status.SendSuccess,
    },
    isLocalNotice: true,
  };
}

function hasSimpleEscalationMessage(transcript) {
  if (!Array.isArray(transcript)) return false;
  return transcript.some(function(item) {
    try {
      if (!item || !item.content || typeof item.content.data !== "string") return false;
      const parsed = JSON.parse(item.content.data);
      if (!parsed || parsed.templateType !== "TouchpointModality") return false;
      const modalities =
        parsed.data &&
        parsed.data.content &&
        parsed.data.content.modalityPayload &&
        parsed.data.content.modalityPayload.modalities;
      if (!modalities || typeof modalities !== "object") return false;
      return Object.keys(modalities).some((key) => key.split("/")[0] === "SimpleEscalation");
    } catch (e) {
      return false;
    }
  });
}

function hasFeedbackChatMessage(transcript) {
  if (!Array.isArray(transcript)) return false;
  return transcript.some(function(item) {
    try {
      if (!item || !item.content || typeof item.content.data !== "string") return false;
      const parsed = JSON.parse(item.content.data);
      if (!parsed || parsed.templateType !== "TouchpointModality") return false;
      const modalities =
        parsed.data &&
        parsed.data.content &&
        parsed.data.content.modalityPayload &&
        parsed.data.content.modalityPayload.modalities;
      if (!modalities || typeof modalities !== "object") return false;
      return Object.keys(modalities).some((key) => key.split("/")[0] === "FeedbackChat");
    } catch (e) {
      return false;
    }
  });
}

var modelUtils = {
  createItemFromIncoming: createItemFromIncoming,
  createOutgoingTranscriptItem: createOutgoingTranscriptItem,
  createFailedItem: createFailedItem,
  createTypingParticipant: createTypingParticipant,
  isRecognizedEvent: isRecognizedEvent,
  createTranscriptItemFromSuccessResponse: createTranscriptItemFromSuccessResponse,
  isAttachmentContentType: isAttachmentContentType,
  getAttachmentContentAndType: getAttachmentContentAndType,
  isMediaAttachmentItem: isMediaAttachmentItem,
  isRejectedAttachmentMessage: isRejectedAttachmentMessage,
  shouldAllowAttachmentReupload: shouldAllowAttachmentReupload,
  getAttachmentRejectionState: getAttachmentRejectionState,
  createIncomingTranscriptReceiptItem: createIncomingTranscriptReceiptItem,
  isTypeMessageOrAttachment: isTypeMessageOrAttachment,
  isParticipantAgentOrCustomer: isParticipantAgentOrCustomer,
  createViewMessageData: createViewMessageData,
  isViewMessage: isViewMessage,
  isPendingComposerLockMessage: isPendingComposerLockMessage,
  isAttachmentExpectedMessage: isAttachmentExpectedMessage,
  hasEnableFileUploadIconMessage: hasEnableFileUploadIconMessage,
  isEnableFileUploadIconMessage: isEnableFileUploadIconMessage,
  hasSimpleEscalationMessage: hasSimpleEscalationMessage,
  hasFeedbackChatMessage: hasFeedbackChatMessage,
  isFeedbackChatMessage: isFeedbackChatMessage,
  createLocalIncomingNotice: createLocalIncomingNotice,
  isSimpleEscalationMessage: isSimpleEscalationMessage,
};

export {modelUtils};
