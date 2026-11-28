export const SVG_MEDIA_TYPE = "image/svg+xml";

// Large SVGs can cause provider request failures when we inline SVG as text.
// Keep this conservative so users get fast feedback at attach-time.
export const MAX_SVG_TEXT_CHARS = 50_000;

// Conservative max dimension (pixels) for raster image attachments.
// OpenAI caps at 2000px always; Anthropic caps at 2000px for many-image (>20) requests.
// Resize at attach-time to avoid provider rejections that persist in history.
export const MAX_IMAGE_DIMENSION = 2000;

// Request-wide cap on media items extracted out of tool results into
// synthetic user messages. Capture-time bounding caps BYTES (execution-wide
// retained budget) and parts per container, but not distinct records across
// a transcript: a looped bridged media tool could otherwise fan out tens of
// thousands of synthetic provider parts that every later request re-processes
// (r28 security). The newest attachments are kept (the model usually needs
// its latest screenshot, not the oldest); older overflow collapses into one
// bounded placeholder. 64 stays under Anthropic's 100-images-per-request
// rejection threshold.
export const MAX_EXTRACTED_TOOL_MEDIA_PARTS_PER_REQUEST = 64;

// Request-wide cap on media payload (base64 characters, which is what goes on the wire). The
// parts cap alone let a long screenshot session resend 40 MB of images on every request, so the
// provider answered HTTP 413 to each retry. Providers reject the whole request body, not one
// image: Anthropic's first-party API allows 128 MB, Claude on Bedrock 20 MB, Claude on Google
// Cloud 30 MB and Anthropic-managed clouds 32 MB; Gemini inline data 20 MB; OpenAI 50 MB of
// images. Routes (Coder, custom base URLs) hide which platform serves a model, so the cap
// fits the smallest of these and leaves room for text. Same eviction as the parts cap.
export const MAX_TOOL_MEDIA_BYTES_PER_REQUEST = 12 * 1024 * 1024;
