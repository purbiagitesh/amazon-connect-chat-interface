import React, {useState, useLayoutEffect, useEffect, useRef, useMemo, useCallback} from "react";
import {useIntl} from 'react-intl'
import styled from "styled-components";
import throttle from "lodash/throttle";
import PT from "prop-types";
import {CONTACT_STATUS, KEYBOARD_KEY_CONSTANTS} from "connect-constants";
import TextareaAutosize from "react-textarea-autosize";
import SendMessageButton from "./SendMessageButton";
import Disclaimer from "./Disclaimer";
import {RichTextEditor} from "../RichMessageComponents";

import {ATTACHMENT_ACCEPT_CONTENT_TYPES, AttachmentStatus, ContentType} from "../datamodel/Model";
import {formatA11yMessage} from "../../../utils/a11y";

// Defaults for the "Standard" and "With Character Counter" Input Field variants (Figma spec).
const DEFAULT_COMPOSER_MAX_LENGTH = 200;
const DEFAULT_CHARACTER_COUNTER_THRESHOLD = 150;
const DEFAULT_COMPOSER_MAX_ROWS = 5;

// The customer can have at most this many files staged/sent together - a
// selection that would push the staged count past it only fills the
// remaining slots (see addFiles); the rest are ignored and a notice explains
// why. Resets to a fresh budget once the batch is sent (attachments clears back to []).
const MAX_ATTACHMENTS_COUNT = 5;

// The total size of  attachments combined must not exceed this value.
// Files that would push  are ignored (see addFiles).
const MAX_CUMULATIVE_SIZE_BYTES = 20 * 1024 * 1024; // 20 MB

// ─── Recording/privacy disclaimer: staying collapsed across a reload ───
// Once the customer collapses the disclaimer (manually, or by sending their
// first message) for a given contact, a page reload that resumes that SAME
// contact must come back collapsed too, not reappear expanded by default -
// only an explicit "Show more" click should ever re-expand it again. A
// genuinely NEW chat (different contactId) still gets the normal expanded
// default per the Figma spec, so this only needs to remember the single
// most-recently-dismissed contactId - this widget only ever has one active
// contact at a time, so there's nothing to key per-contact in storage, and
// it self-overwrites cleanly for the next chat rather than accumulating
// stale entries the way a per-contactId key would.
const DISCLAIMER_DISMISSED_STORAGE_KEY = "ac_disclaimer_dismissed_contact_id";

function persistDisclaimerDismissed(contactId) {
  try {
    window.localStorage.setItem(DISCLAIMER_DISMISSED_STORAGE_KEY, contactId);
  } catch (e) {
    // localStorage unavailable (private browsing, quota, disabled) - the
    // disclaimer just won't remember being dismissed across a reload; never
    // let this affect the current session's behavior.
  }
}

function wasDisclaimerDismissedFor(contactId) {
  try {
    return window.localStorage.getItem(DISCLAIMER_DISMISSED_STORAGE_KEY) === contactId;
  } catch (e) {
    return false;
  }
}

// Only these image types are accepted for upload. HEIC has no universally
// reliable MIME type in browsers, so we also check the file extension as a
// fallback (see isSupportedImageFile below).
const SUPPORTED_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/heic', 'image/heif'];
const SUPPORTED_IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.heic'];
const SUPPORTED_IMAGE_ACCEPT = [...SUPPORTED_IMAGE_MIME_TYPES, ...SUPPORTED_IMAGE_EXTENSIONS].join(',');

function isSupportedImageFile(file) {
  if (SUPPORTED_IMAGE_MIME_TYPES.includes((file.type || '').toLowerCase())) {
    return true;
  }
  const name = (file.name || '').toLowerCase();
  return SUPPORTED_IMAGE_EXTENSIONS.some((ext) => name.endsWith(ext));
}

// ---------------------------------------------------------------------------
// MOCK ATTACHMENT BACKEND ("With Media Attached" Figma variant)
// ---------------------------------------------------------------------------
// AWS Connect chat does not currently expose a multi-attachment upload API -
// the real SDK just sends one raw file per message with no upload-status
// payload. Until that backend contract exists, `mockAttachmentUploadResponse`
// simulates it locally so each media chip has a real async `status` to react
// to (see the `status` field on attachment entries in `addFiles` below).
// The resolved shape here is only a guess at what a future response may look
// like - it is NOT on the critical path for actually sending an attachment
// (that still goes through the real `addAttachment` prop / chatSession).
//
// TO WIRE UP THE REAL API LATER:
//   Swap the body of this function for the real backend/chatSession call,
//   keeping the same resolved shape ({ attachmentId, status }), or update
//   the single call site in `addFiles` if the real response differs.
// ---------------------------------------------------------------------------
const MOCK_ATTACHMENT_UPLOAD_LATENCY_MS = 600;

function mockAttachmentUploadResponse(file) {
  return new Promise((resolve) => {
    setTimeout(() => {
      resolve({
        attachmentId: `mock-${file.name}-${file.lastModified}-${Math.random().toString(36).slice(2)}`,
        // A real backend may resolve AttachmentStatus.REJECTED (oversized file,
        // disallowed type, etc.) - the mock always approves.
        status: AttachmentStatus.APPROVED,
      });
    }, MOCK_ATTACHMENT_UPLOAD_LATENCY_MS);
  });
}

function isMediaFile(file) {
  return file.type.startsWith("image/") || file.type.startsWith("video/");
}

let attachmentIdSeed = 0;
function nextAttachmentId() {
  attachmentIdSeed += 1;
  return `attachment-${Date.now()}-${attachmentIdSeed}`;
}

// "With Character Counter" variant: hidden below the threshold, then tracks length live;
// switches to the error copy once the consumer hits maxLength.
function getCharacterCounterText(intl, count, maxLength, hasError) {
  if (hasError) {
    return intl.formatMessage(
      { id: "chatComposer.characterLimitReached", defaultMessage: "You have reached the character limit of {max}." },
      { max: maxLength }
    );
  }
  return intl.formatMessage(
    { id: "chatComposer.characterLimit", defaultMessage: "Character limit: {count}/{max}" },
    { count, max: maxLength }
  );
}

const ChatComposerWrapper = styled.div`
  margin: 0;
  padding: 0;
`;

const DefaultChatComposerWrapper = styled.div`
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  background: ${(props) => props.disabled
    ? "var(--color-surface-background-disabled-disabled, #F0F0F0)"
    : `var(--ac-widget-composer-background, ${props.theme.palette.white})`};
  border: ${(props) => props.hasError
    ? `var(--ac-widget-composer-error-border, 1px solid ${props.theme.palette.red})`
    : `var(--ac-widget-composer-border, 1px solid ${props.theme.palette.lightGray})`};
  border-radius: var(--ac-widget-composer-border-radius, 24px);
  margin: var(--ac-widget-composer-margin, 8px 16px 16px);

  @media (max-width: 360px) {
    margin: var(--ac-widget-composer-margin-small, 8px 10px 10px);
  }
`;

// Holds the text input and the right-aligned icon cluster (attach + send) on
// one line. Kept as its own `position: relative` row (rather than putting
// that on DefaultChatComposerWrapper) so the icon cluster stays vertically
// centered on this row even when the media chips row above it changes the
// wrapper's total height.
const ComposerInputRow = styled.div`
  position: relative;
  display: flex;
  align-items: center;
`;

// Figma places the attach icon directly to the left of the send button, both
// pinned to the right edge of the pill - grouped together here rather than
// the attach icon living on the opposite side of the input.
const ComposerRightIcons = styled.div`
  position: absolute;
  top: 50%;
  right: var(--ac-widget-composer-send-button-offset, ${(props) => props.theme.spacing.small});
  transform: translateY(-50%);
  display: flex;
  align-items: center;
  gap: var(--ac-widget-composer-icons-gap, ${(props) => props.theme.spacing.mini});
  z-index: 2;
`;

const PaperClipContainer = styled.div`
  cursor: pointer;
  height: auto;
  vertical-align: top;

  button {
    height: 100%;
    width: 100%;
  }

  label {
    align-items: center;
    display: flex;
    cursor: pointer;
    font-size: 0;
    height: 100%;
    margin-bottom: 0;
  }

  input {
    display: none;
  }

  /* Disabled the upload icon as well while attachements are being sent */
  ${(props) => (props.disabled
    ? `
      cursor: not-allowed;
      opacity: 0.5;
      pointer-events: none;

      label {
        cursor: not-allowed;
      }
    `
    : "")}
`;

const IconButton = styled.button`
  background-color: transparent;
  border: 1px solid transparent;
  position: relative;
  padding: 0;
  margin: 0;
  color: ${(props) => props.theme.palette.darkerGray};

  &:hover {
    background: transparent !important;
    border-color: transparent !important;
    color: ${(props) => props.theme.palette.darkerGray} !important;
    text-decoration: none !important;
  }
`;

const AttachmentContainer = styled.div`
  --outgoingMsgBg-background-color: ${(props) => props.theme.chatTranscriptor.outgoingMsgBg};
  display: flex;
  background-color: var(--ac-widget-transcript-customer-bubble-color, var(--outgoingMsgBg-background-color));
  border-radius: 5px;
  margin: 5px;
  padding: ${(props) => props.theme.spacing.mini};
  min-width: 0;

  & > div {
    width: 100%;

    span {
      overflow-wrap: break-word;
    }

    button {
      align-items: center;
      display: inline-flex;
      cursor: pointer;
      margin-left: 5px;
    }
  }

  & + div {
    padding-left: 0;
  }
`;

const TextInput = styled(TextareaAutosize)`
  flex: 1;
  outline: none !important;
  border: none !important;
  box-shadow: none !important;
  -webkit-box-shadow: none !important;
  -moz-box-shadow: none !important;
  color: currentColor !important;
  user-select: text;
  word-break: break-word;
  font-family: inherit;
  padding: ${(props) => props.theme.spacing.small};
  padding-left: ${(props) => props.theme.spacing.base};
  /* Reserves room for the right-aligned attach + send icon cluster
     (ComposerRightIcons) so typed text never runs underneath it. */
  padding-right: var(--ac-widget-composer-icons-clearance, 84px);
  background: transparent;
  line-height: 1.5rem;
  overflow-y: auto;
  min-height: 39px;
  z-index: 2;
  resize: none;
  letter-spacing: ${(props) => props.theme.globals.letterSpacing};
  font-size: var(--ac-widget-composer-fontsize, var(--ac-widget-global-fontsize, 16px));
  border: none;

  /* Figma shows no scrollbar past the 5-line cap; keep the box scrollable
     (text beyond 5 lines must stay reachable) but hide the scrollbar chrome. */
  scrollbar-width: none;
  -ms-overflow-style: none;

  &::-webkit-scrollbar {
    display: none;
  }

  &::placeholder {
    color: ${(props) => props.theme.palette.mediumGray};
    font-size: 12px !important;
    font-weight: normal !important;
    height: 18px !important;
    text-transform: none !important;
    background: transparent !important;
    letter-spacing: normal !important;
    line-height: inherit !important;
  }

  &:focus {
    outline: none !important;
    border: none !important;
    padding: ${(props) => props.theme.spacing.small} !important;
    padding-left: ${(props) => props.theme.spacing.base} !important;
    padding-right: var(--ac-widget-composer-icons-clearance, 84px) !important;
  }

  &:focus-visible {
    outline: none !important;
  }

  &:focus::placeholder {
    color: transparent;
  }

  &:disabled {
    cursor: not-allowed;
  }
`;

const PaperClipIcon = styled.div`
  display: flex;
  font-size: 0;

  svg {
    width: 24px;
    height: 24px;
  }
`;

const CloseIcon = styled.div`
  display: flex;
  font-size: 0;
  svg {
    width: ${({ theme}) => theme.fontsSize.mini};
    height: ${({ theme}) => theme.fontsSize.mini};
  }
`;

// ---------------------------------------------------------------------------
// "With Media Attached" chip carousel (Figma spec)
// ---------------------------------------------------------------------------
const MediaAttachmentsRow = styled.div`
  display: flex;
  align-items: center;
  gap: ${(props) => props.theme.spacing.micro};
  padding: ${(props) => props.theme.spacing.mini} ${(props) => props.theme.spacing.mini} 0;
`;

const MediaChipScrollArea = styled.div`
  display: flex;
  gap: ${(props) => props.theme.spacing.medium};
  overflow-x: auto;
  scroll-behavior: smooth;
  scrollbar-width: none;
  -ms-overflow-style: none;
  /* MediaChipRemoveButton overlaps the top-right corner of each chip, but
     "overflow-x: auto" forces "overflow-y" to compute to "auto" too (per the
     CSS overflow spec), which would clip that overhang. Padding + an equal
     negative margin on the same sides gives the badge room inside the
     scrollable box without changing the chips' visual position. */
  padding: 10px 10px 0 0;
  margin: -10px -10px 0 0;

  &::-webkit-scrollbar {
    display: none;
  }
`;

const MEDIA_CHIP_SIZE_PX = 53;

const MediaChip = styled.div`
  position: relative;
  flex: 0 0 auto;
  width: var(--ac-widget-composer-media-chip-size, ${MEDIA_CHIP_SIZE_PX}px);
  height: var(--ac-widget-composer-media-chip-size, ${MEDIA_CHIP_SIZE_PX}px);
`;

const MediaChipVisual = styled.div`
  width: 100%;
  height: 100%;
  border-radius: var(--ac-widget-composer-media-chip-radius, 12px);
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  background: var(--ac-widget-composer-media-chip-background, ${(props) => props.theme.palette.whisper});
  color: var(--ac-widget-composer-media-chip-icon-color, ${(props) => props.theme.palette.silver});
  border: ${(props) => (props.status === "rejected"
    ? `1px solid var(--ac-widget-composer-media-chip-error-border, ${props.theme.palette.red})`
    : "1px solid transparent")};
  /* Mock upload is purely local bookkeeping today (see mockAttachmentUploadResponse) -
     dim the chip slightly while it's "in flight" so there is somewhere for a
     real pending/loading state to hook in later. */
  opacity: ${(props) => (props.status === "uploading" ? 0.6 : 1)};
  transition: opacity 0.15s ease;

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  svg {
    width: 60%;
    height: 60%;
  }
`;

const MediaChipRemoveButton = styled.button`
  position: absolute;
  top: -6px;
  right: -6px;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: 50%;
  cursor: pointer;
  background: transparent;
  line-height: 0;

  svg {
    width: 20px;
    height: 20px;
  }
`;

const ScrollArrowButton = styled.button`
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  background: transparent;
  cursor: pointer;
  color: var(--ac-widget-composer-media-scroll-arrow-color, ${(props) => props.theme.palette.mediumGray});

  svg {
    width: 18px;
    height: 18px;
  }
`;

function ChevronLeftIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
      <path d="M15 6l-6 6 6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ChevronRightIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
      <path d="M9 6l6 6-6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// Generic placeholder glyph shown until a real thumbnail/preview is
// available for a chip (see previewUrl usage in ChatComposer). Mirrors the
// Figma reference icon: a rounded square with a picture glyph.
function ImagePlaceholderIcon() {
  return (
    <svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
      <path d="M14 8v10H6V8h8Zm0-1H6a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V8a1 1 0 0 0-1-1ZM9.83 12.9 7.83 15.4 6.5 13.83 4.5 16.33h9l-2.86-3.43-.81.99Z" fill="currentColor" />
    </svg>
  );
}

// Circular "x" remove badge overlapping the top-right corner of a chip -
// mirrors the reference icon's badge.
function RemoveBadgeIcon() {
  return (
    <svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
      <circle cx="10" cy="10" r="9" fill="var(--ac-widget-composer-media-chip-badge-bg, #232F3E)" />
      <path d="M7 7l6 6M13 7l-6 6" stroke="white" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

// Attach-media trigger icon (picture glyph + solid "+" badge), replacing the
// previous plain paperclip per the exported Figma "With Media Attached" icon.
function AttachMediaIcon() {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">
      <path d="M18 20H4V6H13V4H4C2.9 4 2 4.9 2 6V20C2 21.1 2.9 22 4 22H18C19.1 22 20 21.1 20 20V11H18V20ZM10.21 16.83L8.25 14.47L5.5 18H16.5L12.96 13.29L10.21 16.83ZM20 4V1H18V4H15C15.01 4.01 15 6 15 6H18V8.99C18.01 9 20 8.99 20 8.99V6H23V4H20Z" fill="#1A1A1A" />
    </svg>
  );
}

const CharacterCounter = styled.div`
  text-align: center;
  color: ${(props) => props.hasError
    ? `var(--ac-widget-composer-error-color, ${props.theme.palette.red})`
    : `var(--ac-widget-composer-counter-color, ${props.theme.palette.mediumGray})`};
  font-size: var(--ac-widget-composer-counter-fontsize, 12px);
  margin: 4px 16px;
`;

// Shown when a file selection is trimmed down to MAX_ATTACHMENTS_COUNT (see
// addFiles) - same error-red treatment as CharacterCounter at its limit.
const AttachmentLimitMessage = styled.div`
  text-align: center;
  color: var(--ac-widget-composer-error-color, ${(props) => props.theme.palette.red});
  font-size: var(--ac-widget-composer-counter-fontsize, 12px);
  font-family: var(--ac-widget-font-family, inherit);
  margin: 0 16px 4px;
`;

// Permanent guidance shown whenever the attach icon is enabled, so users
// know which file types are accepted before they open the picker.
const AttachmentTypeMessage = styled.div`
  text-align: center;
  color: var(--ac-widget-composer-counter-color, ${(props) => props.theme.palette.mediumGray});
  font-size: var(--ac-widget-composer-counter-fontsize, 12px);
  font-family: var(--ac-widget-font-family, inherit);
  margin: 0 16px 4px;
`;

ChatComposer.propTypes = {
  addMessage: PT.func,
  addAttachment: PT.func,
  onTyping: PT.func,
  contactId: PT.string.isRequired,
  contactStatus: PT.string.isRequired,
  onTypingValidityTime: PT.number,
  composerConfig: PT.object,
  disclaimerConfig: PT.object,
  disabled: PT.bool,
  attachmentStepActive: PT.bool,
};

ChatComposer.defaultProps = {
  onTypingValidityTime: 10 * 1000,
  disabled: false,
  attachmentStepActive: false,
};

export default function ChatComposer({addMessage, addAttachment, onTyping, contactId, contactStatus, onTypingValidityTime, textInputRef, composerConfig, disclaimerConfig, disabled, attachmentStepActive}) {
  let logger;
  // Must persist across renders, otherwise the iOS focus jitter guard resets on every keystroke.
  const mobileJitterRef = useRef(false);
  if (window.connect && window.connect.LogManager) {
    logger = window.connect.LogManager.getLogger({
      prefix: "ChatInterface-ChatComposer",
    });
  }
  const [message, setMessage] = useState("");
  // Multiple staged attachments: [{ id, file, isMedia, isVideo, previewUrl, status }].
  // `status` is "uploading" | "ready" | "rejected" and is only ever set by
  // the mock in mockAttachmentUploadResponse() today - see the comment there
  // for how to wire in the real backend response later.
  const [attachments, setAttachments] = useState([]);
  const fileInputRef = useRef(null);
  const mediaScrollRef = useRef(null);
  const [canScrollMediaLeft, setCanScrollMediaLeft] = useState(false);
  const [canScrollMediaRight, setCanScrollMediaRight] = useState(false);
  // Recording/privacy disclaimer: expanded by default at the start of a new
  // session, auto-collapses the first time the consumer sends a message,
  // and stays toggleable (Show more/less) for the rest of that session.
  const [isDisclaimerExpanded, setIsDisclaimerExpanded] = useState(true);
  const [hasSentFirstMessage, setHasSentFirstMessage] = useState(false);
  const [isInputFocused, setIsInputFocused] = useState(false);
  // Mirrors `attachments` for use in the unmount cleanup effect below without
  // making that effect re-run (and re-subscribe) on every attachment change.
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  // Tracks the previous staged-attachment count so the refocus effect below
  // can tell an addition from a removal.
  const prevAttachmentsLengthRef = useRef(attachments.length);
  // Persistent "you can only attach N files" notice - shown when addFiles has
  // to drop files past MAX_ATTACHMENTS_COUNT, cleared when the user types,
  // sends, removes a chip, or makes a clean selection (see each call site).
  const [attachmentLimitMessage, setAttachmentLimitMessage] = useState(false);
  // Persistent "total size exceeds 20 MB" notice - shown when addFiles rejects
  // a file that would push the cumulative staged size over MAX_CUMULATIVE_SIZE_BYTES.
  const [attachmentSizeLimitMessage, setAttachmentSizeLimitMessage] = useState(false);
  // True from the moment sendAttachments() fires the addAttachment call(s)
  // until every one of those promises has settled - i.e. the upload
  // transport step is done, not the later async APPROVED/REJECTED
  // moderation result (see sendAttachments). Used to lock the text input and
  // the attach icon for that window (see isComposerDisabled below), matching
  // how the composer already locks for QuickReply (the `disabled` prop).
  const [isSendingAttachments, setIsSendingAttachments] = useState(false);
  // Locks the same way the composer already locks for QuickReply (the
  // `disabled` prop from Chat.js) - text input greyed out/non-editable and
  // the attach icon dimmed/inert - while attachment(s) selected in this
  // composer are still being sent.
  const isComposerDisabled = disabled || isSendingAttachments;
  // Attach icon gets its own stricter disable: also locks when the staged
  // count reaches the cap so the OS file picker can't be opened again.
  const isAttachIconDisabled = isComposerDisabled || attachments.length >= MAX_ATTACHMENTS_COUNT;

  useEffect(() => {
    logger && logger.info("Component mounted.");
  }, [logger]);

  // A new contactId means a new chat session - the disclaimer reappears in
  // its default expanded state per the Figma spec. Resuming the SAME
  // contactId (e.g. after a page reload) instead respects whatever was
  // last persisted for it - collapsed stays collapsed - see
  // DISCLAIMER_DISMISSED_STORAGE_KEY above.
  useEffect(() => {
    setIsDisclaimerExpanded(!wasDisclaimerDismissedFor(contactId));
    setHasSentFirstMessage(false);
  }, [contactId]);

  useEffect(() => {
    return () => {
      attachmentsRef.current.forEach((entry) => entry.previewUrl && URL.revokeObjectURL(entry.previewUrl));
    };
  }, []);

  // Refocuses the text input only when a staged attachment is *removed*
  // (backspace, or a chip's own remove button) so typing can continue right
  // away. Skipped when one is *added* (attach-icon file picker) - stealing
  // focus into the (still empty) input there would start the caret
  // blinking while the customer is still looking at the newly staged media
  // chips, which reads as a distracting glitch (see the reported "cursor
  // blinking while attaching images" issue).
  useLayoutEffect(() => {
    const previousLength = prevAttachmentsLengthRef.current;
    prevAttachmentsLengthRef.current = attachments.length;
    if (attachments.length >= previousLength) {
      return;
    }
    if (!textInputRef || !textInputRef.current || !textInputRef.current.focus) {
      return;
    }
    textInputRef.current.focus();
  }, [attachments.length, textInputRef]);

  // launcher.js swallows native focus (to beat host modal focus traps), so React's onFocus never fires there.
  const onTextInputFocusRef = useRef(onTextInputFocus);
  onTextInputFocusRef.current = onTextInputFocus;
  useEffect(() => {
    const el = textInputRef && textInputRef.current;
    if (!el || !el.addEventListener) {
      return undefined;
    }
    const handler = () => onTextInputFocusRef.current();
    el.addEventListener("ac-widget-focus", handler);
    return () => el.removeEventListener("ac-widget-focus", handler);
  }, [textInputRef, contactStatus]);

  function hasSameContent(event) {
    return event.target.innerText === message;
  }

  function onInput(event) {
    if (!event.shiftKey && event.key === KEYBOARD_KEY_CONSTANTS.ENTER) {
      event.preventDefault();
      sendMessage();

      return false;
    } else {
      if (!hasSameContent(event)) {
        throttledOnTyping();
      }
      if (event.target.value !== message) {
        setAttachmentLimitMessage(false);
        setAttachmentSizeLimitMessage(false);
      }
      setMessage(event.target.value);
    }

    if (event.key === KEYBOARD_KEY_CONSTANTS.DELETE || event.key === KEYBOARD_KEY_CONSTANTS.BACKSPACE) {
      if (attachments.length > 0 && message === "") {
        event.preventDefault();
        // Removes the most recently attached chip first, like clearing
        // tokens in a normal text field.
        removeAttachment(attachments[attachments.length - 1].id);
        return;
      }
    }
  }

  /**
   * Fix for https://app.asana.com/0/1200039825797577/1202475657019640/f
   * Bug: In iOS browser when we focus on input elem, virtual keyboard pops up on top of the chat content and we can not scroll and view entire chat.
   * Fix: We create a temp input element at top of screen and set focus, then we set focus back to the actual input element.
   *      This forces the viewport scrollbar to recalculate scroll position initially to focus on top of the new viewport screen and then to the bottom which brings actual input element within the new viewport.
   *      Note: "new viewport" - refers to the small screen after virtual keyboard is displayed on iphone.
   */
  function onTextInputFocus() {
    setIsInputFocused(true);
    if (!mobileJitterRef.current && isIphone()) {
      mobileJitterRef.current = true;
      const tempInputElem = document.createElement("input");
      // Must stay focusable (so no display:none), but should never be visible to the user.
      tempInputElem.setAttribute("aria-hidden", "true");
      tempInputElem.tabIndex = -1;
      tempInputElem.style.cssText =
        "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;border:0;padding:0;margin:0;pointer-events:none;font-size:16px;";
      const chatWidgetWrapper = document.querySelector('[data-testid="amazon-connect-chat-wrapper"] div');
      if (chatWidgetWrapper) {
        chatWidgetWrapper.appendChild(tempInputElem);
        tempInputElem.focus();
      }

      setTimeout(() => {
        textInputRef && textInputRef.current && textInputRef.current.focus();
        tempInputElem.remove();
        mobileJitterRef.current = false;
      }, 300);
    }
  }

  function onTextInputBlur() {
    setIsInputFocused(false);
  }

  function isIphone() {
    const userAgent = window.navigator && window.navigator.userAgent;
    return userAgent && userAgent.search(/iPhone/i) !== -1;
  }

  /**
   * Cancel any pending (not flushed) typing events, send the message (and attachment if applicable), and clear input bar.
   */
  function sendMessage() {
    // SendMessageButton has no disabled state of its own (isActive is purely
    // visual) and stays clickable/keyboard-activatable regardless of the
    // text input's own disabled state - so once the chat has ended
    // (isComposerDisabled, see Chat.js's isChatEnded), this is the one
    // place that actually has to stop the send from reaching the dead
    // contact, rather than just disabling the input.
    if (isComposerDisabled) {
      return;
    }
    throttledOnTyping.cancel();
    sendTextMessage(message);
    setMessage("");
    setAttachmentLimitMessage(false);
    setAttachmentSizeLimitMessage(false);

    if (attachments.length > 0) {
      sendAttachments();
      clearFileInput();
    }

    if (!hasSentFirstMessage) {
      setHasSentFirstMessage(true);
      setIsDisclaimerExpanded(false);
      persistDisclaimerDismissed(contactId);
    }
  }

  // Collapsing (manually, via "Show less") is persisted the same way the
  // auto-collapse-on-first-message above is, so a later reload still comes
  // back collapsed. Re-expanding during the current session does NOT clear
  // that persisted flag - it's a live, in-session convenience, not an
  // instruction to start reappearing expanded on every future reload too.
  function toggleDisclaimerExpanded() {
    setIsDisclaimerExpanded((expanded) => {
      const next = !expanded;
      if (!next) {
        persistDisclaimerDismissed(contactId);
      }
      return next;
    });
  }

  const throttleOptions = useMemo(
    () => ({trailing: false, leading: true}),
    []
  );

  const throttledOnTyping = useMemo(
    () =>
      throttle(
        () => {
          onTyping().then(() => {
            console.log("On typing event");
          });
        },
        onTypingValidityTime,
        throttleOptions
      ),
    [onTyping, onTypingValidityTime, throttleOptions]
  );

  function sendTextMessage(text) {
    if (text.trim()) {
      addMessage(contactId, {text});
    }
  }

  function sendMarkdownMessage(markdownMessage) {
    throttledOnTyping.cancel();
    if (markdownMessage.trim()) {
      addMessage(contactId, {
        text: markdownMessage,
        type: ContentType.MESSAGE_CONTENT_TYPE.TEXT_MARKDOWN,
      });
    }
  }

  function updateAttachment(id, changes) {
    setAttachments((current) => current.map((entry) => (entry.id === id ? {...entry, ...changes} : entry)));
  }

  function showAttachmentLimitMessage() {
    logger && logger.info(`Attachment limit of ${MAX_ATTACHMENTS_COUNT} reached; extra file(s) ignored.`);
    setAttachmentLimitMessage(true);
  }

  function showAttachmentSizeLimitMessage() {
    logger && logger.info(`Cumulative attachment size limit of 20MB reached; extra file(s) ignored.`);
    setAttachmentSizeLimitMessage(true);
  }

  function addFiles(fileList) {
    const files = Array.from(fileList || []).filter(isSupportedImageFile);
    if (!files.length) {
      return;
    }

    // Never let staged attachments exceed MAX_ATTACHMENTS_COUNT: a selection
    // that would push past it only fills the remaining slots (possibly zero
    // if already at the cap) - the rest are ignored, not staged.
    const remainingSlots = Math.max(MAX_ATTACHMENTS_COUNT - attachments.length, 0);
    const filesForSlots = files.slice(0, remainingSlots);
    if (filesForSlots.length < files.length) {
      showAttachmentLimitMessage();
    } else {
      setAttachmentLimitMessage(false);
    }
    if (!filesForSlots.length) {
      return;
    }

    // 20 MB cumulative size gate: 
    // cap: Files that would push it over are dropped silently here (the error
    // banner below explains).
    const currentTotalSize = attachments.reduce((sum, entry) => sum + entry.file.size, 0);
    let runningSize = currentTotalSize;
    const acceptedFiles = [];
    let sizeLimitExceeded = false;
    for (const file of filesForSlots) {
      if (runningSize + file.size <= MAX_CUMULATIVE_SIZE_BYTES) {
        acceptedFiles.push(file);
        runningSize += file.size;
      } else {
        sizeLimitExceeded = true;
      }
    }
    if (sizeLimitExceeded) {
      showAttachmentSizeLimitMessage();
    } else {
      setAttachmentSizeLimitMessage(false);
    }
    if (!acceptedFiles.length) {
      return;
    }

    const newEntries = acceptedFiles.map((file) => {
      const media = isMediaFile(file);
      return {
        id: nextAttachmentId(),
        file,
        isMedia: media,
        // Images get a real local preview since we already have the file in
        // the browser.
        previewUrl: media ? URL.createObjectURL(file) : null,
        status: "uploading",
      };
    });

    setAttachments((current) => [...current, ...newEntries]);
    logger && logger.info(`${newEntries.length} file(s) added.`);

    // MOCK: see mockAttachmentUploadResponse() above - this is where a real
    // backend upload-status response would be consumed once available.
    newEntries.forEach((entry) => {
      mockAttachmentUploadResponse(entry.file).then((response) => {
        updateAttachment(entry.id, {
          status: response.status === AttachmentStatus.APPROVED ? "ready" : "rejected",
        });
      });
    });
  }

  function removeAttachment(id) {
    setAttachmentLimitMessage(false);
    setAttachmentSizeLimitMessage(false);
    setAttachments((current) => {
      const entry = current.find((item) => item.id === id);
      if (entry && entry.previewUrl) {
        URL.revokeObjectURL(entry.previewUrl);
      }
      return current.filter((item) => item.id !== id);
    });
    logger && logger.info(`Attachment removed.`);
  }

  function onFileInput(e) {
    // Belt-and-braces alongside the disabled file input/attach icon (see
    // isComposerDisabled) - guards the rare case of a file dialog that was
    // already open when a send started, resolving after the icon went
    // inert.
    if (isComposerDisabled) {
      return;
    }
    addFiles(e.target.files);
  }

  function clearFileInput() {
    attachments.forEach((entry) => entry.previewUrl && URL.revokeObjectURL(entry.previewUrl));
    setAttachments([]);
    fileInputRef.current.value = null;
    logger && logger.info(`Attachments cleared.`);
  }

  function sendAttachments() {
    // AWS Connect chat sends one attachment per message, so a multi-file
    // composer selection is fanned out into one addAttachment call per file,
    // in the order they were attached. Anything the mock (or a future real
    // check) has flagged "rejected" is skipped.
    const filesToSend = attachments.filter((entry) => entry.status !== "rejected");
    if (!filesToSend.length) {
      return;
    }

    // addAttachment (chatSession.addOutgoingAttachment -> sendAttachment)
    // resolves once the upload transport call itself finishes - success or
    // failure, since ChatSession already catches per-file send errors
    // internally rather than rejecting. That's "sent", as distinct from the
    // separate, later APPROVED/REJECTED moderation result that arrives
    // asynchronously over the websocket. Lock the input for that window so
    // the customer can't type/send while the attachment(s) are still going
    // out, then unlock once every one of them has settled.
    setIsSendingAttachments(true);
    Promise.all(filesToSend.map((entry) => addAttachment(contactId, entry.file)))
      .catch(() => {
        // Defensive only - addAttachment is not expected to reject (see
        // above), but guard against the input getting stuck disabled if it
        // ever does.
      })
      .finally(() => setIsSendingAttachments(false));
  }

  function sendAttachmentGivenFile(file) {
    addAttachment(contactId, file);
  }

  // "With Media Attached" variant only applies to images/videos; other file
  // types (pdf, doc, etc.) keep the pre-existing filename-row treatment.
  const mediaAttachments = attachments.filter((entry) => entry.isMedia);
  const documentAttachments = attachments.filter((entry) => !entry.isMedia);

  const updateMediaScrollState = useCallback(() => {
    const el = mediaScrollRef.current;
    if (!el) {
      return;
    }
    setCanScrollMediaLeft(el.scrollLeft > 0);
    setCanScrollMediaRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
  }, []);

  useEffect(() => {
    updateMediaScrollState();
  }, [mediaAttachments.length, updateMediaScrollState]);

  function scrollMediaBy(direction) {
    const el = mediaScrollRef.current;
    if (!el) {
      return;
    }
    el.scrollBy({left: direction * MEDIA_CHIP_SIZE_PX * 2, behavior: "smooth"});
  }

  const intl = useIntl();
  // "Standard" variant: placeholder shown until the consumer starts typing.
  const ariaLabel = intl.formatMessage({
    id: "chatComposer.placeholder",
    defaultMessage: "Type a message"
  });
  const placeholder = attachments.length === 0 ? ariaLabel : "";

  const maxLength = (composerConfig && composerConfig.maxLength) || DEFAULT_COMPOSER_MAX_LENGTH;
  const characterCounterThreshold = (composerConfig && composerConfig.characterCounterThreshold) || DEFAULT_CHARACTER_COUNTER_THRESHOLD;
  const isAtCharacterLimit = message.length >= maxLength;
  const showCharacterCounter = isAtCharacterLimit || message.length >= characterCounterThreshold;
  const characterCounterText = getCharacterCounterText(intl, message.length, maxLength, isAtCharacterLimit);

  const richMessagingComposer = (
    <RichTextEditor
      allowedFileContentTypes={ATTACHMENT_ACCEPT_CONTENT_TYPES}
      attachmentsEnabled={composerConfig && composerConfig.attachmentsEnabled && attachmentStepActive}
      sendMessage={sendMarkdownMessage}
      sendAttachment={sendAttachmentGivenFile}
      placeholder={placeholder}
      onTyping={throttledOnTyping}
    ></RichTextEditor>
  );

  const defaultComposer = (
    <>
    <DefaultChatComposerWrapper hasError={isAtCharacterLimit} disabled={isComposerDisabled}>
      {composerConfig && composerConfig.attachmentsEnabled && mediaAttachments.length > 0 && (
        <MediaAttachmentsRow data-testid="customer-chat-media-attachments">
          {canScrollMediaLeft && (
              <ScrollArrowButton
                type="button"
                aria-label={intl.formatMessage({ id: 'Chat.ShowPreviousAttachment', defaultMessage: 'Show previous attachment' })}
                onClick={() => scrollMediaBy(-1)}
              >
                <ChevronLeftIcon />
            </ScrollArrowButton>
          )}
          <MediaChipScrollArea ref={mediaScrollRef} onScroll={updateMediaScrollState}>
            {mediaAttachments.map((entry) => (
              <MediaChip key={entry.id}>
                <MediaChipVisual status={entry.status}>
                  {entry.previewUrl ? (
                    <img src={entry.previewUrl} alt={entry.file.name} />
                  ) : (
                    <ImagePlaceholderIcon />
                  )}
                </MediaChipVisual>
                <MediaChipRemoveButton
                  type="button"
                  aria-label={formatA11yMessage(intl, "Chat.RemoveAttachmentNamed", { fileName: entry.file.name })}
                  onClick={() => removeAttachment(entry.id)}
                >
                  <RemoveBadgeIcon />
                </MediaChipRemoveButton>
              </MediaChip>
            ))}
          </MediaChipScrollArea>
          {canScrollMediaRight && (
              <ScrollArrowButton
                type="button"
                aria-label={intl.formatMessage({ id: 'Chat.ShowMoreAttachments', defaultMessage: 'Show more attachments' })}
                onClick={() => scrollMediaBy(1)}
              >
                <ChevronRightIcon />
            </ScrollArrowButton>
          )}
        </MediaAttachmentsRow>
      )}
      <ComposerInputRow>
          {documentAttachments.map((entry) => (
            <AttachmentContainer key={entry.id}>
              <div>
                <span>{entry.file.name}</span>
                <IconButton onClick={() => removeAttachment(entry.id)} aria-label={formatA11yMessage(intl, "Chat.RemoveAttachmentNamed", { fileName: entry.file.name })}>
                  <CloseIcon>
                    <svg viewBox="0 0 13 13" xmlns="http://www.w3.org/2000/svg" fill="currentColor" aria-hidden="true" focusable="false">
                      <path d="M13 1.3L11.7 0 6.5 5.2 1.3 0 0 1.3l5.2 5.2L0 11.7 1.3 13l5.2-5.2 5.2 5.2 1.3-1.3-5.2-5.2z" fillRule="evenodd" />
                    </svg>
                  </CloseIcon>
                </IconButton>
              </div>
            </AttachmentContainer>
          ))}
          <TextInput
            data-testid="customer-chat-text-input"
            ref={textInputRef}
            value={message}
            onInput={onInput}
            onKeyPress={onInput}
            onKeyDown={onInput}
            onFocus={onTextInputFocus}
            onBlur={onTextInputBlur}
            aria-label={ariaLabel}
            placeholder={placeholder}
            tabIndex="0"
            spellCheck="true"
            maxLength={maxLength}
            maxRows={DEFAULT_COMPOSER_MAX_ROWS}
            disabled={isComposerDisabled}
            style={{ outline: 'none' }}
          />
          {/* Figma pins the attach icon immediately to the left of send,
              both right-aligned in the pill - grouped in one cluster rather
              than splitting attach (left) and send (right) across the row. */}
          <ComposerRightIcons>
            {composerConfig && composerConfig.attachmentsEnabled && attachmentStepActive && (
              <PaperClipContainer
                tabIndex={isAttachIconDisabled ? -1 : 0}
                disabled={isAttachIconDisabled}
                aria-disabled={isAttachIconDisabled}
                data-testid="customer-chat-attachment-icon"
                onKeyDown={(e) => {
                  // if space or enter is pressed
                  if (
                    !isAttachIconDisabled &&
                    (e.key === KEYBOARD_KEY_CONSTANTS.SPACE || e.key === KEYBOARD_KEY_CONSTANTS.ENTER)
                  ) {
                    e.preventDefault();
                    document.getElementById(`customer-chat-file-select-${contactId}`).click();
                  }
                }}
              >
                <IconButton aria-label={intl.formatMessage({id: 'Chat.AttachFile', defaultMessage: 'Attach a file'})} disabled={isAttachIconDisabled} style={{ verticalAlign: 'middle' }}>
                  <label htmlFor={`customer-chat-file-select-${contactId}`}>
                    <PaperClipIcon>
                      <AttachMediaIcon />
                    </PaperClipIcon>
                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      id={`customer-chat-file-select-${contactId}`}
                      data-testid={`customer-chat-file-select`}
                      accept={SUPPORTED_IMAGE_ACCEPT}
                      onChange={onFileInput}
                      aria-label={formatA11yMessage(intl, "Chat.AttachFile")}
                      tabIndex={-1}
                      disabled={isAttachIconDisabled}
                    />
                  </label>
                </IconButton>
              </PaperClipContainer>
            )}
            <SendMessageButton isActive={!!message || attachments.length > 0} sendMessage={sendMessage.bind(this)} />
          </ComposerRightIcons>
      </ComposerInputRow>
    </DefaultChatComposerWrapper>
    {showCharacterCounter && (
      <CharacterCounter
        key={isAtCharacterLimit ? "limit" : "count"}
        data-testid="customer-chat-character-counter"
        hasError={isAtCharacterLimit}
        role={isAtCharacterLimit ? "alert" : undefined}
      >
        {characterCounterText}
      </CharacterCounter>
    )}
    {attachmentLimitMessage && (
      <AttachmentLimitMessage role="alert" data-testid="customer-chat-attachment-limit-message">
        {intl.formatMessage(
          { id: "chatComposer.attachmentLimitMessage", defaultMessage: "You can attach up to {max} files at a time." },
          { max: MAX_ATTACHMENTS_COUNT }
        )}
      </AttachmentLimitMessage>
    )}
    {attachmentSizeLimitMessage && (
      <AttachmentLimitMessage role="alert" data-testid="customer-chat-attachment-size-limit-message"> {/* snapshot marker only — no getByTestId call references this */}
        {intl.formatMessage({
          id: "chatComposer.attachmentSizeLimitMessage",
          defaultMessage: "Total size of all uploaded images cannot exceed 20MB.",
        })}
      </AttachmentLimitMessage>
    )}
    {composerConfig && composerConfig.attachmentsEnabled && attachmentStepActive && (
      <AttachmentTypeMessage data-testid="customer-chat-attachment-type-message">
        {intl.formatMessage({
          id: "chatComposer.attachmentTypeMessage",
          defaultMessage: "Uploaded images should be less than 20MB in size & image file type should be JPG, JPEG, PNG or HEIC",
        })}
      </AttachmentTypeMessage>
    )}
    </>
  );

  // Figma spec calls for a plain single-line composer with no Bold/Italic/list/link/emoji
  // toolbar, so the rich-text composer is force-disabled here regardless of
  // composerConfig.richMessagingEnabled. To restore rich text formatting (e.g. if the design
  // changes back), set FORCE_DISABLE_RICH_MESSAGING to false.
  const FORCE_DISABLE_RICH_MESSAGING = true;

  return (
    <ChatComposerWrapper className="composer">
      { contactStatus === CONTACT_STATUS.CONNECTED && (
        <Disclaimer
          expanded={isDisclaimerExpanded}
          onToggleExpand={toggleDisclaimerExpanded}
          highlighted={isInputFocused}
          privacyPolicyUrl={disclaimerConfig && disclaimerConfig.privacyPolicyUrl}
          termsOfUseUrl={disclaimerConfig && disclaimerConfig.termsOfUseUrl}
          disclaimerMessage={disclaimerConfig && disclaimerConfig.disclaimerMessage}
          consumerHealthDataPrivacyStatementUrl={disclaimerConfig && disclaimerConfig?.consumerHealthDataPrivacyStatementUrl}
        />
      )}
      { contactStatus === CONTACT_STATUS.CONNECTED && (
          composerConfig && composerConfig.richMessagingEnabled && !FORCE_DISABLE_RICH_MESSAGING
              ? richMessagingComposer
              : defaultComposer)
      }
    </ChatComposerWrapper>
  );
}
