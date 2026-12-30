import { runInNewContext } from 'node:vm';
import type { CDPSession } from 'playwright-core';
import { expect, it } from 'vitest';
import { installWebMcpObserver } from '../src/browser/webmcp-observer.js';

interface StubTool {
  name: string;
  description: string;
  inputSchema: string;
  origin: string;
  source?: unknown;
  window?: unknown;
  annotations?: Record<string, unknown>;
}

interface SnapshotResult {
  supported: boolean;
  incomplete: boolean;
  tools: Array<{
    name: string;
    description: string;
    inputSchemaJson: string;
    origin: string;
    active: boolean;
    annotations: Record<string, boolean> | null;
  }>;
}

async function runObserverWithTools(
  buildTools: (mainWindow: object, otherFrame: object) => StubTool[],
): Promise<SnapshotResult> {
  let injectedSource = '';
  const session = {
    async send(method: string, params?: { source?: string }) {
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        injectedSource = params?.source ?? '';
      }
      return {};
    },
  } as unknown as CDPSession;

  await installWebMcpObserver(session);
  expect(injectedSource).not.toBe('');

  const mainWindow = {};
  const otherFrame = {};
  const stubTools = buildTools(mainWindow, otherFrame);

  const globalTarget: Record<string, unknown> = {
    window: mainWindow,
    document: {
      modelContext: {
        getTools: async () => stubTools,
        addEventListener: () => undefined,
      },
    },
  };
  globalTarget.globalThis = globalTarget;

  runInNewContext(injectedSource, globalTarget);
  const snapshot = globalTarget.__agentrailNativeSnapshot as
    (() => Promise<SnapshotResult>) | undefined;
  expect(typeof snapshot).toBe('function');
  return snapshot!();
}

const baseTool = {
  name: 'search_docs',
  description: 'Search docs',
  inputSchema: '{"type":"object"}',
  origin: 'https://example.com',
};

it.each<{
  label: string;
  makeTool: (mainWindow: object, otherFrame: object) => StubTool;
  expectedNames: string[];
  expectedIncomplete: boolean;
}>([
  {
    label: 'valid tool with only source set to window',
    makeTool: (mainWindow) => ({ ...baseTool, source: mainWindow }),
    expectedNames: ['search_docs'],
    expectedIncomplete: false,
  },
  {
    label: 'valid tool with only legacy window field set to window',
    makeTool: (mainWindow) => ({ ...baseTool, window: mainWindow }),
    expectedNames: ['search_docs'],
    expectedIncomplete: false,
  },
  {
    label: 'tool with source pointing to another frame',
    makeTool: (_mainWindow, otherFrame) => ({
      ...baseTool,
      source: otherFrame,
    }),
    expectedNames: [],
    expectedIncomplete: true,
  },
  {
    label: 'tool with legacy window pointing to another frame',
    makeTool: (_mainWindow, otherFrame) => ({
      ...baseTool,
      window: otherFrame,
    }),
    expectedNames: [],
    expectedIncomplete: true,
  },
  {
    label: 'tool where source points to another frame even if window matches',
    makeTool: (mainWindow, otherFrame) => ({
      ...baseTool,
      source: otherFrame,
      window: mainWindow,
    }),
    expectedNames: [],
    expectedIncomplete: true,
  },
])(
  'snapshots $label cleanly',
  async ({ makeTool, expectedNames, expectedIncomplete }) => {
    const result = await runObserverWithTools((mainWindow, otherFrame) => [
      makeTool(mainWindow, otherFrame),
    ]);
    expect(result.supported).toBe(true);
    expect(result.incomplete).toBe(expectedIncomplete);
    expect(result.tools.map((tool) => tool.name)).toEqual(expectedNames);
  },
);
