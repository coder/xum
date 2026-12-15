// Which repo files under src/ are tests or test support rather than shipped code. One rule for
// scripts/check-test-seam-comments.ts (what counts as production source) and
// scripts/oracles/affected.mjs (what counts as an oracle's test-side input).

// Test and support directories, including Storybook mocks under src/browser/stories/ and data
// fixtures (src/**/__fixtures__/).
const SUPPORT_DIRS = [
  "__tests__",
  "__mocks__",
  "__fixtures__",
  "test",
  "tests",
  "testing",
  "mocks",
  "stories",
];

/** Whether a repo-relative, forward-slash path names a test or test-support file. */
export function isTestSupportPath(relPath) {
  const segments = relPath.split("/");
  const base = segments[segments.length - 1];
  if (segments.slice(0, -1).some((dir) => SUPPORT_DIRS.includes(dir))) return true;
  // foo.test.ts, foo.spec.ts, foo.testHarness.ts, foo.testUtils.ts, foo.testChild.ts,
  // foo.test-fixture.ts, foo.stories.tsx.
  if (/\.(?:test|spec)[\w-]*\.[cm]?[jt]sx?$/.test(base)) return true;
  // tear's model tests: foo.tear.ts, foo.tear.tsx.
  if (/\.tear\.[cm]?[jt]sx?$/.test(base)) return true;
  if (/\.stories\.[cm]?[jt]sx?$/.test(base)) return true;
  // testUtils.ts, testHelpers.ts, testRemoteRuntime.ts, test-isolation.d.ts.
  if (/^test(?:[A-Z_.-])/.test(base)) return true;
  // refinementTestHelpers.ts, fileLockTestHelpers.ts, workspaceStoreTestOverlay.ts,
  // GoogleSearchToolCall.fixtures.ts, DesktopBridgeServer.nodeFixture.ts.
  if (/Test(?:Helpers?|Harness|Utils|Fixtures?|Overlay|Child)\b/.test(base)) return true;
  return /\.(?:\w*[fF]ixtures?)\.[cm]?[jt]sx?$/.test(base);
}
