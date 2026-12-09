import {modelUtils} from "./Utils";
import {ATTACHMENT_MESSAGE, PARTICIPANT_MESSAGE, AttachmentStatus, ContentType, Direction} from "./Model";

const MAX = 2;

const upload = (id, sentTime, status) => ({
  id,
  type: ATTACHMENT_MESSAGE,
  transportDetails: {direction: Direction.Outgoing, sentTime},
  Attachments: [{ContentType: "image/png", Status: status}],
});
const rejected = (id, sentTime) => upload(id, sentTime, AttachmentStatus.REJECTED);
const approved = (id, sentTime) => upload(id, sentTime, AttachmentStatus.APPROVED);
const enableFileUploadMessage = (id, sentTime) => ({
  id,
  type: PARTICIPANT_MESSAGE,
  transportDetails: {direction: Direction.Incoming, sentTime},
  content: {
    type: ContentType.MESSAGE_CONTENT_TYPE.TEXT_PLAIN,
    data: JSON.stringify({
      templateType: "TouchpointModality",
      data: {content: {modalityPayload: {modalities: {"EnableFileUpload/en-US": {}}}}},
    }),
  },
});

describe("getAttachmentRejectionState / shouldAllowAttachmentReupload", () => {
  test("allows two re-uploads, then locks out on the third rejection", () => {
    const transcript = [rejected("a", 0)];
    expect(modelUtils.shouldAllowAttachmentReupload(transcript, MAX)).toBe(true);
    transcript.push(rejected("b", 100));
    expect(modelUtils.shouldAllowAttachmentReupload(transcript, MAX)).toBe(true);
    transcript.push(rejected("c", 200));
    expect(modelUtils.shouldAllowAttachmentReupload(transcript, MAX)).toBe(false);
    expect(modelUtils.getAttachmentRejectionState(transcript, MAX)).toEqual({
      newestAttemptRejected: true,
      lockedOut: true,
      lockoutAttemptId: "c",
    });
  });

  test("a multi-file batch counts as a single attempt", () => {
    const transcript = [rejected("a1", 0), rejected("a2", 1), rejected("a3", 2)];
    expect(modelUtils.getAttachmentRejectionState(transcript, MAX).lockedOut).toBe(false);
    expect(modelUtils.shouldAllowAttachmentReupload(transcript, MAX)).toBe(true);
  });

  test("a compliant upload resets the rejection run", () => {
    const transcript = [rejected("a", 0), rejected("b", 100), approved("c", 200), rejected("d", 300)];
    expect(modelUtils.getAttachmentRejectionState(transcript, MAX).lockedOut).toBe(false);
  });

  test("a later EnableFileUpload step lifts the lockout", () => {
    const transcript = [
      enableFileUploadMessage("m1", -10),
      rejected("a", 0),
      rejected("b", 100),
      rejected("c", 200),
      enableFileUploadMessage("m2", 300),
    ];
    expect(modelUtils.getAttachmentRejectionState(transcript, MAX).lockedOut).toBe(false);
  });
});
