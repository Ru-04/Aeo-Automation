/**
 * Platform-neutral adapter capabilities.
 *
 * Capture layout, citation extraction and completion observation are driven
 * entirely by selector semantics and the shared DOM contract -- they contain no
 * ChatGPT-specific logic, despite living in the ChatGPT adapter where they were
 * first written and proven.
 *
 * They are re-exported here under neutral names so a second adapter reuses the
 * implementations rather than growing a parallel copy. A copy would drift, and
 * these are exactly the guarantees that must not differ between platforms: a
 * capture is validated the same way, a citation state settles the same way, and
 * a completion quorum means the same thing regardless of which model answered.
 *
 * A platform whose behaviour genuinely differs supplies that difference through
 * its selector registry, or by composing these rather than editing them.
 */

export { ChatGPTCaptureLayoutCapability as CaptureLayoutCapability } from "./adapters/chatgpt/capture-layout.js";
export { ChatGPTCitationExtractionCapability as CitationExtractionCapability } from "./adapters/chatgpt/citations.js";
export { ChatGPTCompletionCapabilityService as CompletionCapabilityService } from "./adapters/chatgpt/completion.js";
export { describeControl, OBSERVABLE_CONTROL_ATTRIBUTES } from "./adapters/chatgpt/observation.js";

export type {
  CompletionTransition,
  SanitizedControlObservation,
  StreamingLifecycleObservation,
  StreamingSelectorObservation,
} from "./adapters/chatgpt/observation.js";
export type {
  CaptureRegionObservations,
  CaptureRestoreHandle,
  CitationExtraction,
  CitationLink,
  RestoreVerification,
} from "./adapters/chatgpt/types.js";
