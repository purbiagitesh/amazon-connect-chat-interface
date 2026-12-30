import {ContentType, InteractiveMessageType, QuickReplyDisplayStyle} from "../components/Chat/datamodel/Model";
import {INTERACTIVE_MESSAGE} from "../components/Chat/constants";
import * as DOMPurify from 'dompurify';

export function shouldDisplayMessageForType(correntType) {
  let isValid = false;
  for (let key in ContentType.MESSAGE_CONTENT_TYPE) {
    if (ContentType.MESSAGE_CONTENT_TYPE[key] === correntType) {
      isValid = true;
    }
  }
  return isValid;
}

export function getTimeFromTimeStamp(timeStamp) {
  return new Date(timeStamp).getTime();
}

// Converts a LanguageContext selectedLanguage (e.g. id "de_DE") to a BCP 47 locale.
export function getLocaleFromLanguage(selectedLanguage) {
  return selectedLanguage && selectedLanguage.id ? selectedLanguage.id.replace("_", "-") : [];
}

// timestamp is in epoch seconds (matches transportDetails.sentTime)
export function formatTimeDisplay(timestamp, locale = []) {
  const d = new Date(0);
  d.setUTCSeconds(timestamp);
  return d.toLocaleTimeString(locale, { hour: "numeric", minute: "numeric" });
}
export function formatDateDisplay(timestamp, locale = []) {
  const d = new Date(0);
  d.setUTCSeconds(timestamp);
  return d.toLocaleDateString(locale, { month: "long", day: "numeric" });
}

// Formats an ISO-like order date (e.g. "2026-09-14 05:26:30+00:00") as "September 14, 2026".
// Values that can't be parsed (e.g. already-formatted "May 1, 2026") are returned unchanged.
export function formatOrderDate(orderDate, locale = "en-US") {
  if (!orderDate || typeof orderDate !== "string") return orderDate;
  if (!/^\d{4}-\d{2}-\d{2}/.test(orderDate.trim())) return orderDate;
  const d = new Date(orderDate.trim().replace(" ", "T"));
  if (isNaN(d.getTime())) return orderDate;
  return d.toLocaleDateString(locale, { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
}

export function createInteractiveMessagePayload(
  selectedElement,
  preIndex,
  nextIndex,
  listId,
  templateType,
  referenceId,
  isCarouselElem = false,
  listTitle,
  carouselTemplateId
) {
  if (isCarouselElem) {
    return {
        text: JSON.stringify({
          templateIdentifier: carouselTemplateId,
          listTitle,
          selectionText: selectedElement.title
        })
    }
  }

  const payload = {text: selectedElement.title};
  if (
    selectedElement.actionDetail &&
    (selectedElement.actionDetail === INTERACTIVE_MESSAGE.ACTIONS.SHOW_MORE ||
      selectedElement.actionDetail ===
        INTERACTIVE_MESSAGE.ACTIONS.PREVIOUS_OPTIONS)
  ) {
    const requestBody = {
      version: INTERACTIVE_MESSAGE.VERSION,

      data: {
        actionName: selectedElement.actionDetail,
        preIndex,
        nextIndex,
        listId,
        templateType,
        referenceId,
      },
      action: selectedElement.actionDetail,
    };
    const jsonStr = JSON.stringify(requestBody);
    payload.text = jsonStr;
    payload.type = ContentType.MESSAGE_CONTENT_TYPE.INTERACTIVE_RESPONSE;
  }
  return payload;
}

// Recognizes only the one shape we repair - our backend's Python
// str(dict)/repr(dict) output, which opens with a single-quoted key, e.g.
// {'templateType': ...}. Anything else that fails JSON.parse (plain chat
// text, corrupted data, etc.) is left alone rather than guessed at.
function isKnownMalformedFormat(str) {
  return /^\s*\{\s*'/.test(str);
}

// Converts that one known malformed shape's quote delimiters into valid
// JSON. Not a blind ' -> " replace - apostrophes can legitimately appear
// inside message text (e.g. "don't"), and Python's repr() already handles
// that by switching a string's own delimiter to " whenever its content
// contains an apostrophe. So this only has to track whichever quote
// character opened the current string and copy through to its matching
// close, decoding \n along the way (the one escape the payload uses for
// its title's embedded line breaks).
function convertKnownMalformedFormatToJSON(input) {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let value = "";
      i++;
      while (i < input.length && input[i] !== quote) {
        if (input[i] === "\\" && i + 1 < input.length) {
          value += input[i + 1] === "n" ? "\n" : input[i + 1];
          i += 2;
        } else {
          value += input[i];
          i++;
        }
      }
      i++; // consume closing quote
      out += JSON.stringify(value);
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/**
 * Parses `message.content.data`:
 *
 *   content.data
 *       |
 *       v
 *   JSON.parse()
 *       |
 *   success --> existing renderer
 *       | failure
 *       v
 *   known BE malformed format?
 *       | yes                    | no
 *       v                        v
 *   controlled conversion    existing renderer
 *   -> JSON.parse()          (undefined - falls through to
 *       |                     the existing plain-text path)
 *       v
 *   existing renderer
 *
 * @param {string} data
 * @returns {object|undefined} parsed payload, or undefined if it's neither
 *   valid JSON nor the one recognized malformed shape
 */
export function safeParseInteractiveMessageJSON(data) {
  if (typeof data !== "string") {
    return undefined;
  }
  try {
    return normalizeTouchpointModality(JSON.parse(data));
  } catch (e) {
    // fall through - only the recognized malformed shape gets converted
  }
  if (!isKnownMalformedFormat(data)) {
    return undefined;
  }
  try {
    return normalizeTouchpointModality(JSON.parse(convertKnownMalformedFormatToJSON(data)));
  } catch (e) {
    return undefined;
  }
}

// ─── Agentic CX Modality Parser Configuration not Agentic core response────────────────────────────────
// To support a new Agentic CX template:
//   1. Add its parent key (normalized, no locale suffix) to MODALITY_PARENT_KEYS
//   2. Add its data-array child key to MODALITY_CHILD_KEYS (if it uses a new one)
//   3. Add an entry to MODALITY_CONFIG_MAP describing the component and field mapping
//
// Generative-node keys from Agentic CX designer carry a locale suffix
// (e.g. "YesNoGenNode/en-US"). The lookup below strips the suffix automatically,
// so only the base name goes here and in MODALITY_CONFIG_MAP.
// The parser logic below never needs to change — only this config does.
// Supported parent keys inside modalityPayload.modalities
const MODALITY_PARENT_KEYS = [
  "CaseMenu",
  "YesNo",
  "LeaveQueue",
  "StackedMenu",
  "ReshipMenu",
  "OrderMenu",
  "OrderConfirmation", 
  // Generative-node modalities — same base name, locale suffix stripped at lookup time
  "YesNoGenNode",
  "ListSelection",
  "ListSelectionStepper",
  // ACXD-triggered prompt to enable the file upload icon in the composer
  // Key arrives as "EnableFileUpload/en-US"; locale suffix is stripped at lookup time
  "EnableFileUpload",
  // Silent detection modalities — message rendered as plain text bubble; no UI action here
  "SimpleEscalation",
  "FeedbackChat",
];

// Supported child data-array keys inside each parent modality object (used for validation)
const MODALITY_CHILD_KEYS = [
  "cases",
  "options",
  "orders",
  "option",
  "products",
];

// Per-parent config: templateType to render + toContent(modality, parsed) that
// returns the exact content shape the target component reads.
// `parsed` is the full message object — use it when the component needs data
// from outside the modality block (e.g. QuickReply needs the title text).
const MODALITY_CONFIG_MAP = {
  // CaseMenu: two bubbles — title text above, carousel cards below.
  // Returned as MultiPart so ChatTranscriptor splits it into separate items.
  CaseMenu: {
    templateType: "MultiPart",
    toContent: (modality, parsed) => ({
      elements: [
        {
          templateType: "Text",
          data: { content: { title: parsed.data.content.modalityPayload.message } },
        },
        {
          templateType: "CaseCarousel",
          data: {
            content: {
              elements: [
                ...(modality.cases || []).map((c) => ({
                  title: c.caseId,
                  subtitle: `${c.dateCreated} | ${c.reasonL2}`,
                })),
                ...(modality.secondaryAction ? [{ title: modality.secondaryAction.label }] : []),
              ],
            },
          },
        },
      ],
    }),
  },
  YesNo: {
    templateType: "QuickReply",
    // QuickReply renders its own title bubble + option chips in one message — no MultiPart needed.
    // sendAsPlainText: true tells ReplyElement to send the label as plain text ("Yes"/"No")
    // instead of the structured INTERACTIVE_RESPONSE envelope — Agentic CX expects plain text.
    toContent: (modality, parsed) => ({
      title: parsed.data.content.modalityPayload.message,
      elements: (modality.options || []).map((opt) => ({ title: opt.label })),
      sendAsPlainText: true,
    }),
  },
  LeaveQueue: {
    templateType: "QuickReply",
    toContent: (modality, parsed) => ({
      title: parsed.data.content.modalityPayload.message,
      elements: (modality.options || []).map((opt) => ({ title: opt.label })),
      sendAsPlainText: true,
    }),
  },
  // StackedMenu: rename "StackedMenu" to whatever key Agentic CX team provides.
  // Renders as a vertical full-width stacked QuickReply (displayStyle: "stack").
  // Sends the selected option as plain text — same contract as YesNo.
  StackedMenu: {
    templateType: "QuickReply",
    toContent: (modality, parsed) => ({
      title: parsed.data.content.modalityPayload.message,
      displayStyle: "stack",
      elements: (modality.options || []).map((opt) => ({ title: opt.label })),
      sendAsPlainText: true,
    }),
  },
  // ReshipMenu: rename to actual key confirmed by Agentic CX team.
  // ReshipCaseCreation reads content.title + content.elements[].{title, emphasis}.
  ReshipMenu: {
    templateType: "ReshipCaseCreation",
    toContent: (modality, parsed) => ({
      title: parsed.data.content.modalityPayload.message,
      elements: (modality.options || []).map((opt) => ({
        title: opt.label,
        emphasis: opt.emphasis,
      })),
    }),
  },
  // YesNoGenNode: generative-node variant of YesNo — identical rendering.
  // The contract sends "YesNoGenNode/en-US" as the key; locale is stripped at lookup time.
  YesNoGenNode: {
    templateType: "QuickReply",
    toContent: (modality, parsed) => ({
      title: parsed.data.content.modalityPayload.message,
      elements: (modality.options || []).map((opt) => ({ title: opt.label })),
      sendAsPlainText: true,
    }),
  },
  // OrderConfirmation: rename to actual key confirmed by Agentic CX team.
  // Two bubbles — title text above (modalityPayload.message), ListConfirmation card below.
  // Returned as MultiPart so ChatTranscriptor splits them into separate items.
  OrderConfirmation: {
    templateType: "MultiPart",
    toContent: (modality, parsed) => ({
      elements: [
        {
          templateType: "Text",
          data: { content: { title: parsed.data.content.modalityPayload.message } },
        },
        {
          templateType: "ListConfirmation",
          data: {
            content: {
              order: {
                orderNumber: modality.orderNumber,
                orderDate: modality.orderDate,
                products: (modality.products || []).map((p) => {
                  const variant = p.product && p.product.variants && p.product.variants[0];
                  const shade = variant && variant.shade && variant.shade !== "null" ? variant.shade : null;
                  const size = variant && variant.size && variant.size !== "null" ? variant.size : null;
                  return {
                    name: p.name,
                    qty: p.qty,
                    ...(shade ? { shade } : {}),
                    ...(size && !shade ? { size } : {}),
                  };
                }),
                yesLabel: modality.yesLabel,
                noLabel: modality.noLabel,
                yesMessage: modality.yesMessage,
                noMessage: modality.noMessage,
              },
            },
          },
        },
      ],
    }),
  },
  // EnableFileUpload: renders only the bot's text message — no button shown.
  // Must use MultiPart (a valid InteractiveMessageType) wrapping a Text element;
  // The attach icon is enabled separately by hasEnableFileUploadIconMessage() in Utils.js.
  // Key arrives as "EnableFileUpload/en-US"; locale suffix is stripped at lookup time.
  EnableFileUpload: {
    templateType: "MultiPart",
    toContent: (modality, parsed) => ({
      elements: [
        {
          templateType: "Text",
          data: { content: { title: parsed.data.content.modalityPayload.message } },
        },
      ],
    }),
  },
  // SimpleEscalation: silent detection modality — render message as plain text bubble only.
  // Detection exposed via hasSimpleEscalationMessage() in Utils.js for future UI actions.
  SimpleEscalation: {
    templateType: "MultiPart",
    toContent: (modality, parsed) => ({
      elements: [
        {
          templateType: "Text",
          data: { content: { title: parsed.data.content.modalityPayload.message } },
        },
      ],
    }),
  },
  // FeedbackChat: silent detection modality — render message as plain text bubble only.
  // Detection exposed via hasFeedbackChatMessage() in Utils.js for future UI actions.
  FeedbackChat: {
    templateType: "MultiPart",
    toContent: (modality, parsed) => ({
      elements: [
        {
          templateType: "Text",
          data: { content: { title: parsed.data.content.modalityPayload.message } },
        },
      ],
    }),
  },
  OrderMenu: {
    templateType: "MultiPart",
    toContent: (modality, parsed) => ({
      elements: [
        {
          templateType: "Text",
          data: { content: { title: parsed.data.content.modalityPayload.message } },
        },
        {
          templateType: "OrderCarousel",
          data: {
            content: {
              orders: (modality.orders || []).map((order) => ({
                ...order,
                products: (order.products || []).map((p) => {
                  const variant = p.product && p.product.variants && p.product.variants[0];
                  const shade = variant && variant.shade && variant.shade !== "null" ? variant.shade : null;
                  const size = variant && variant.size && variant.size !== "null" ? variant.size : null;
                  return {
                    name: p.name,
                    qty: p.qty,
                    price: shade ? `Shade: ${shade}` : size || "",
                  };
                }),
              })),
            },
          },
          metadata: (() => {
            const sa = modality.secondaryActions;
            const actions = Array.isArray(sa) ? sa : (sa && typeof sa === "object" ? [sa] : []);
            return actions.length > 0
              ? {
                  testId: "order-carousel-fallback",
                  ctas: actions.map((a, i) => ({
                    testId: `order-carousel-fallback-cta-${i}`,
                    label: a.label,
                    message: a.choiceValue,
                  })),
                }
              : undefined;
          })(),
        },
      ],
    }),
  },
  // ListSelection: single card — title from modalityPayload.message, products from modality.
  // ACXD sends "quantity" (not "qty"), "sku" (not "id"), and variant options as option1/option2
  // (not shade/size). This mapper normalises all three before the component sees the data.
  ListSelection: {
    templateType: "ListSelection",
    toContent: (modality, parsed) => ({
      title: parsed.data.content.modalityPayload.message,
      subtitle: modality.subtitle,
      confirmLabel: modality.confirmLabel,
      secondaryCta: modality.secondaryCta,
      products: (modality.products || []).map((p, i) => {
        const variant = p.product && p.product.variants && p.product.variants[0];
        const shade = variant && variant.option1 && variant.option1 !== "null" ? variant.option1 : null;
        const size  = variant && variant.option2 && variant.option2 !== "null" ? variant.option2 : null;
        return {
          id: p.sku || `p${i}`,
          name: p.name,
          qty: p.quantity,
          ...(shade ? { shade } : {}),
          ...(size && !shade ? { size } : {}),
        };
      }),
    }),
  },
  // ListSelectionStepper: same field mapping as ListSelection plus quantityLabel,
  // which drives the "of N <label>" text in the NumericStepper (e.g. "Damaged",
  // "Wrong", "Missing"). ACXD picks the label; the component stays the same.
  ListSelectionStepper: {
    templateType: "ListSelectionStepper",
    toContent: (modality, parsed) => ({
      title: parsed.data.content.modalityPayload.message,
      subtitle: modality.subtitle,
      confirmLabel: modality.confirmLabel,
      quantityLabel: modality.quantityLabel,
      secondaryCta: modality.secondaryCta,
      products: (modality.products || []).map((p, i) => {
        const variant = p.product && p.product.variants && p.product.variants[0];
        const shade = variant && variant.option1 && variant.option1 !== "null" ? variant.option1 : null;
        const size  = variant && variant.option2 && variant.option2 !== "null" ? variant.option2 : null;
        return {
          id: p.sku || `p${i}`,
          name: p.name,
          qty: p.quantity,
          ...(shade ? { shade } : {}),
          ...(size && !shade ? { size } : {}),
        };
      }),
    }),
  },
};
/**
 * Generic parser for TouchpointModality payloads from Agentic CX designer.
 */
function normalizeTouchpointModality(parsed) {
  if (!parsed || parsed.templateType !== "TouchpointModality") return parsed;

  const modalities =
    parsed.data &&
    parsed.data.content &&
    parsed.data.content.modalityPayload &&
    parsed.data.content.modalityPayload.modalities;

  if (!modalities || typeof modalities !== "object") return parsed;

  // Step 1: find the raw modality key whose normalized form (locale suffix stripped)
  // matches a configured parent key. "YesNoGenNode/en-US" → base "YesNoGenNode".
  //
  // FeedbackChat and SimpleEscalation are silent-detection-only modalities: they
  // may arrive alongside a visual companion (e.g. StackedMenu) in the same payload.
  // Always prefer the visual key for rendering; fall back to the silent key only
  // when it is the sole modality present (solo payload → renders as text bubble).
  const rawParentKey =
    Object.keys(modalities).find((rawKey) => {
      const base = rawKey.split("/")[0];
      return MODALITY_PARENT_KEYS.includes(base) && base !== "FeedbackChat" && base !== "SimpleEscalation";
    }) ||
    Object.keys(modalities).find((rawKey) =>
      MODALITY_PARENT_KEYS.includes(rawKey.split("/")[0])
    );
  if (!rawParentKey) {
    console.warn("[ModalityParser] No supported parent key found in modalities:", Object.keys(modalities));
    return parsed;
  }
  const parentKey = rawParentKey.split("/")[0];
  if (!MODALITY_CONFIG_MAP[parentKey]) {
    console.warn("[ModalityParser] No config entry for parent key:", parentKey);
    return parsed;
  }

  const modality = modalities[rawParentKey];
  const config = MODALITY_CONFIG_MAP[parentKey];

  // Step 2: validate a known child data-array key exists in the modality
  const childKey = MODALITY_CHILD_KEYS.find((k) => Array.isArray(modality[k]));
  if (!childKey) {
    console.warn("[ModalityParser] No supported child key found in modality:", parentKey, Object.keys(modality));
    return parsed;
  }
  // Step 3:  content shaping entirely to the config entry
  return {
    ...parsed,
    templateType: config.templateType,
    data: { ...parsed.data, content: config.toContent(modality, parsed) },
  };
}
/**
 * Frontend validations for interactive messages
 *  - Client will always receive a valid template to render
 *  - Frontend will truncate fields
 *  - Upper limits not enforced by backend, beyond a 20k char limit for the entire message
 *
 * Documentation: https://docs.aws.amazon.com/connect/latest/adminguide/interactive-messages.html
 */
export const INTERACTIVE_MESSAGE_CONSTRAINTS = {
  [InteractiveMessageType.PANEL]: {
    titleCharLimit: 400,
    subtitleCharLimit: 400,
    elementTitleCharLimit: 400
  },
  [InteractiveMessageType.LIST_PICKER]: {
    titleCharLimit: 400,
    subtitleCharLimit: 400,
    elementTitleCharLimit: 400,
    elementSubtitleCharLimit: 400,
  },
  [InteractiveMessageType.TIME_PICKER]: {
    titleCharLimit: 400,
    subtitleCharLimit: 400,
  },
  [InteractiveMessageType.CAROUSEL]: {
    titleCharLimit: 400,
  },
  [InteractiveMessageType.QUICK_REPLY]: {
    titleCharLimit: 400,
    replyOptionCharLimit: 200,
  },
  [InteractiveMessageType.RESHIP_CASE_CREATION]: {
    titleCharLimit: 400,
    replyOptionCharLimit: 200,
  }
}

/**
 * Truncates a string for interactive message based on hard-coded constraints
 *
 * @param {string} str - input string to truncate (e.g. title, subtitle).
 * @param {string} InteractiveMessageType - interactive message templateType.
 * @param {string} fieldLimitKey - field key for contraint (e.g. titleCharLimit).
 * @returns {string} the truncated string.
 */
export const truncateStrFromCharLimit = (str, InteractiveMessageType, fieldLimitKey) => {
  const templateContraints = INTERACTIVE_MESSAGE_CONSTRAINTS[InteractiveMessageType] || {};
  const MAX_LENGTH = templateContraints[fieldLimitKey] || 0;

  if (!(str && typeof str === "string" && MAX_LENGTH)) {
    return "";
  }

  /**
   * Mitigate Interactive Message fields XSS vulnerabilites with `dompurify`
   *
   * React will always render these passed template field values as strings not HTML.
   * React auto-escapes by default unless using dangerouslySetInnerHTML.
   */
  const sanitizedStr = DOMPurify.sanitize(str);

  if (sanitizedStr.length <= MAX_LENGTH) {
    return sanitizedStr;
  } else {
    console.warn(`[${InteractiveMessageType} template] ${fieldLimitKey} of ${MAX_LENGTH} was exceeded`)
    return sanitizedStr.substring(0, MAX_LENGTH) + "...";
  }
}
/**
 * Sanitizes a string for interactive message rendering without truncating it.
 * Used where the field (e.g. QuickReply's title) should never be cut short,
 * but still needs the same XSS mitigation as truncateStrFromCharLimit above.
 *
 * @param {string} str - input string to sanitize.
 * @returns {string} the sanitized string.
 */
export const sanitizeInteractiveMessageStr = (str) => {
  if (!(str && typeof str === "string")) {
    return "";
  }
  return DOMPurify.sanitize(str);
}
/* -------------------------------------------------------------------------
 * QuickReply rating / feedback handling
 *
 * Shared by the render path (QuickReply.js shows the Figma face/digit chip
 * glyphs for these) and the send path (buildQuickReplyResponsePayload below,
 * which flattens the answer to plain text so Connect/Lex intent matching
 * fires the same way it does for a free-typed reply).
 * ---------------------------------------------------------------------- */

// The fixed 1-5 feedback scale.
export const RATING_QUICK_REPLY_VALUES = ["1", "2", "3", "4", "5"];

/**
 * Resolves a QuickReply element to its rating value ("1".."5"), or undefined.
 * Some bot integrations don't set element.value at all (just a descriptive
 * title like "1 Very Dissatisfied") - fall back to the leading digit in the
 * title so a rating scale still resolves either way.
 */
export function getQuickReplyElementRatingValue(element) {
  if (element && element.value !== undefined && element.value !== null) {
    return String(element.value);
  }
  const match = /^\s*([1-5])(?!\d)/.exec((element && element.title) || "");
  return match ? match[1] : undefined;
}

/**
 * Render-path check: should this QuickReply show the Figma face/digit rating
 * chips? True when the bot marks it explicitly (content.displayStyle ===
 * "rating") OR its elements are exactly the 1-5 scale (regardless of order),
 * so existing bot payloads get the chip icons without a bot-side change.
 *
 * This is intentionally looser than isFeedbackRatingQuickReply below - it only
 * affects how the chips look, never the wire format of the response.
 *
 * @param {object} content - a QuickReply content object (title, elements,
 *   displayStyle).
 * @returns {boolean}
 */
export function isRatingQuickReply(content) {
  if (!content || typeof content !== "object") {
    return false;
  }
  //Added condition for other CTA buttons to be look like feedback one.
  if (content.displayStyle === QuickReplyDisplayStyle.RATING 
    || content.displayStyle === QuickReplyDisplayStyle.STACK
  ){
    return true;
  }
  const {elements} = content;
  return (
    Array.isArray(elements) &&
    elements.length === RATING_QUICK_REPLY_VALUES.length &&
    RATING_QUICK_REPLY_VALUES.every((value) =>
      elements.some((element) => getQuickReplyElementRatingValue(element) === value))
  );
}

/**
 * Send-path check: should a tap on this QuickReply go out as plain text
 * instead of the interactive.response envelope?
 *
 * True when the interactive payload carries a feedback-flow `metadata` marker
 * (`nucId` / `actionExpected`, which the feedback BE attaches to every prompt
 * in the flow - rating scales AND the Yes/No resolution question) OR the bot
 * set the explicit `content.displayStyle === "rating"` marker.
 *
 * Any other QuickReply - from LEX / VA or any integration that sends neither
 * signal - keeps the interactive.response contract untouched.
 *
 * @param {object} content - a QuickReply content object.
 * @param {object} [metadata] - the interactive payload's top-level `metadata`
 *   object (sibling of `data`), if any.
 * @returns {boolean}
 */
export function isFeedbackFlowQuickReply(content, metadata) {
  if (
    metadata && typeof metadata === "object" &&
    (metadata.nucId != null || metadata.actionExpected != null)
  ) {
    return true;
  }
  return (
    !!content && typeof content === "object" &&
    content.displayStyle === QuickReplyDisplayStyle.RATING
  );
}

/**
 * Rewrites an outgoing QuickReply interactive.response to plain text when the
 * prompt it answers belongs to the feedback flow, so Connect/Lex runs intent
 * matching on the answer ("2 Dissatisfied", "Yes") exactly as it would for a
 * free-typed reply.
 *
 * The QuickReply component always emits the structured interactive.response
 * envelope; the decision to flatten lives here (called from ChatSession)
 * because it depends on the *incoming* prompt's payload - specifically its
 * `metadata` marker, which the component never receives. Any response that is
 * not a QuickReply interactive.response, or whose prompt is not a feedback-
 * flow QuickReply (LEX / VA and every other integration), is returned
 * unchanged.
 *
 * @param {{text: string, type: string}} outgoingData - the message about to be sent.
 * @param {object} [lastIncomingInteractive] - the last incoming interactive
 *   payload, already JSON-parsed ({templateType, data: {content}, metadata}).
 * @returns {{text: string, type: string}} the original data, or a text/plain rewrite.
 */
export function flattenFeedbackQuickReplyResponse(outgoingData, lastIncomingInteractive) {
  if (!outgoingData || outgoingData.type !== ContentType.MESSAGE_CONTENT_TYPE.INTERACTIVE_RESPONSE) {
    return outgoingData;
  }
  let parsedOutgoing;
  try {
    parsedOutgoing = JSON.parse(outgoingData.text);
  } catch (e) {
    return outgoingData;
  }
  if (
    !parsedOutgoing ||
    parsedOutgoing.templateType !== InteractiveMessageType.QUICK_REPLY ||
    typeof parsedOutgoing.action !== "string"
  ) {
    return outgoingData;
  }
  if (!lastIncomingInteractive || lastIncomingInteractive.templateType !== InteractiveMessageType.QUICK_REPLY) {
    return outgoingData;
  }
  const incomingContent = lastIncomingInteractive.data && lastIncomingInteractive.data.content;
  if (!isFeedbackFlowQuickReply(incomingContent, lastIncomingInteractive.metadata)) {
    return outgoingData;
  }
  return {
    text: parsedOutgoing.action,
    type: ContentType.MESSAGE_CONTENT_TYPE.TEXT_PLAIN,
  };
}

/**
 * Generates the url to fetch guides renderer
 */
export const constructGuidesRendererUrl = (instanceAlias, rendererVersion) => {
  if (!instanceAlias || !rendererVersion) {
    console.warn("[GuidesInChat] Unable to generate guides renderer url. Chat will not be able to render views");
    return '';
  }
  // instanceAlias/rendererVersion are interpolated directly into a script src -
  // restrict both to safe characters so this can only ever build a URL under
  // *.my.connect.aws, never break out to an attacker-controlled host/path.
  const SAFE_ALIAS = /^[a-zA-Z0-9-]+$/;
  const SAFE_VERSION = /^[a-zA-Z0-9.-]+$/;
  if (!SAFE_ALIAS.test(instanceAlias) || !SAFE_VERSION.test(rendererVersion)) {
    console.warn("[GuidesInChat] Invalid instanceAlias/version - refusing to generate guides renderer url");
    return '';
  }
  const url = `https://${instanceAlias}.my.connect.aws/connectwidget/static/views/renderer/${rendererVersion}/index.js`;
  return url;
}

/**
 * Insert script in head to fetch guides renderer if required
 * @param {object} props props that were passed with the init call for this widget
 */
export const setupGuidesRenderer = (props) => {
  const logger = connect.LogManager ? connect.LogManager.getLogger({prefix: "ChatInterface-Chat"}): console;
  if (props.guidesInChat) {
    const version = props.guidesInChat.version || 'latest';
    const instanceAlias = props.guidesInChat.instanceAlias;
    if (instanceAlias) {
      const guidesRendererUrl = constructGuidesRendererUrl(instanceAlias, version);
      logger && logger.debug('[GuidesInChat] Using guides renderer url ',guidesRendererUrl);

      const script = document.createElement("script");
      script.src = guidesRendererUrl;
      document.head.appendChild(script);
    } else {
      logger && logger.warn('[GuidesInChat] Could not find necessary configuration to fetch renderer. Guides in chat may not render');
    }
  } else {
    logger &&logger.warn('[GuidesInChat] Configuration was not provided. Guides in chat may not render if used outside of connect communication widget');
  }
}
