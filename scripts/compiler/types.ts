/**
 * Shared types, paths, and constants for the offline Catppuccin userstyles compiler.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { discordAdapter } from '../../src/adapters/sites/discord';
import { gitlabAdapter } from '../../src/adapters/sites/gitlab';
import type {
  AccentId,
  AdapterCategory,
  FlavorId,
  SiteAdapter,
  SiteAdapterMetadata,
  StyleMatchRule,
} from '../../src/shared/types';

// ---------------------------------------------------------------------------
// Ambient CJS Loader Interfaces (`less` & `usercss-meta`)
// ---------------------------------------------------------------------------

export interface LessFileLoadResult {
  contents: string;
  filename: string;
}

export interface LessFileManagerInstance {
  supports(filename: string): boolean;
  supportsSync(): boolean;
  loadFile(filename: string): Promise<LessFileLoadResult>;
  loadFileSync(filename: string): LessFileLoadResult;
}

export interface LessFileManagerCtor {
  new (): LessFileManagerInstance;
}

export interface LessModule {
  FileManager: LessFileManagerCtor;
  environment: {
    addFileManager(fm: LessFileManagerInstance): void;
  };
  render(
    input: string,
    options: {
      filename?: string;
      globalVars?: Record<string, string | number>;
      compress?: boolean;
      syncImport?: boolean;
    },
  ): Promise<{ css: string }>;
}

export interface UsercssVarMeta {
  default: string | number;
}

export interface UsercssMetaModule {
  parse(
    source: string,
    options?: { allowErrors?: boolean },
  ): {
    metadata: {
      name?: string;
      description?: string;
      version?: string;
      vars?: Record<string, UsercssVarMeta>;
    };
  };
}

// ---------------------------------------------------------------------------
// Paths & Constants
// ---------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
export const COMPILER_DIR = path.dirname(__filename);
export const SCRIPTS_DIR = path.resolve(COMPILER_DIR, '..');
export const ROOT = path.resolve(SCRIPTS_DIR, '..');
export const VENDOR_DIR = path.join(ROOT, 'vendor', 'catppuccin-userstyles');
export const VENDOR_LIB_DIR = path.join(VENDOR_DIR, 'lib');
export const VENDOR_STYLES_DIR = path.join(VENDOR_DIR, 'styles');
export const VENDOR_EXT_DIR = path.join(VENDOR_DIR, 'external-css');
export const AUDIT_MANIFEST_PATH = path.join(VENDOR_DIR, 'audit-manifest.json');
export const GENERATED_STYLES_DIR = path.join(ROOT, 'generated', 'styles');
export const GENERATED_ADAPTERS_DIR = path.join(
  ROOT,
  'src',
  'adapters',
  'generated',
);
export const MATCHER_OUT_PATH = path.join(
  GENERATED_ADAPTERS_DIR,
  'upstream-matcher.ts',
);
export const CATALOG_OUT_PATH = path.join(
  GENERATED_ADAPTERS_DIR,
  'upstream-catalog.ts',
);
export const CACHE_PATH = path.join(ROOT, '.cache', 'compile-styles.json');

export const COMPILER_CACHE_VERSION = 'v2-modular-1';
export const LIB_URL_PREFIX = 'https://userstyles.catppuccin.com/lib';

export const CATEGORY_ORDER: readonly AdapterCategory[] = [
  'code',
  'social',
  'media',
  'search',
  'knowledge',
  'ai',
  'productivity',
  'other',
];

// ---------------------------------------------------------------------------
// Manifest, Pipeline & Worker Contracts
// ---------------------------------------------------------------------------

export interface ManifestStyleEntry {
  readonly slug: string;
  readonly name: string;
  readonly link: string | null;
  readonly category: AdapterCategory;
  readonly hosts: readonly string[];
  readonly version: string | null;
  readonly status: 'working' | 'working_with_caveats';
  readonly caveat: string | null;
  readonly note: string | null;
  readonly upstreamRef: string;
  readonly hasTwitchOverlaySplit?: boolean;
}

export interface AuditManifest {
  readonly styles: readonly ManifestStyleEntry[];
}

export interface UnwrappedSection {
  readonly rules: readonly StyleMatchRule[];
  readonly css: string;
}

export type VariantMatrix = Record<FlavorId, Record<AccentId, UnwrappedSection[]>>;

export interface CompiledStyleOutcome {
  readonly id: string;
  readonly bundleBytes: number;
  readonly zipBytes: number;
  readonly groupsCount: number;
  readonly sectionsCount: number;
  readonly flavorSlotCount: number;
  readonly accentSlotCount: number;
  readonly outputSha256: string;
  readonly metadata?: SiteAdapterMetadata;
}

export interface StyleCacheRecord {
  readonly inputHash: string;
  readonly outcomes: readonly CompiledStyleOutcome[];
}

export interface CompilerCacheFile {
  readonly version: string;
  readonly entries: Record<string, StyleCacheRecord>;
}

export interface CustomAdapterSpec {
  readonly id: 'discord' | 'gitlab';
  readonly adapter: SiteAdapter;
  readonly hostname: string;
  readonly testUrl: string;
  readonly rules: readonly StyleMatchRule[];
  readonly sourceFiles: readonly string[];
}

export const CUSTOM_BUNDLE_SPECS: readonly CustomAdapterSpec[] = [
  {
    id: 'discord',
    adapter: discordAdapter,
    hostname: 'discord.com',
    testUrl: 'https://discord.com/channels/@me',
    rules: [{ type: 'domain', value: 'discord.com' }],
    sourceFiles: [
      path.join(ROOT, 'src', 'adapters', 'sites', 'discord.ts'),
      path.join(ROOT, 'src', 'adapters', 'common.ts'),
      path.join(ROOT, 'src', 'shared', 'palette.ts'),
    ],
  },
  {
    id: 'gitlab',
    adapter: gitlabAdapter,
    hostname: 'gitlab.com',
    testUrl: 'https://gitlab.com/explore',
    rules: [{ type: 'domain', value: 'gitlab.com' }],
    sourceFiles: [
      path.join(ROOT, 'src', 'adapters', 'sites', 'gitlab.ts'),
      path.join(ROOT, 'src', 'adapters', 'common.ts'),
      path.join(ROOT, 'src', 'shared', 'palette.ts'),
    ],
  },
];

export interface VerifyTarget {
  readonly slug: string;
  /** Optional concrete URL for rule-filtered section check; omit to verify ALL sections of the style. */
  readonly testUrl?: string;
  /** Verify all 4 flavors x 14 accents (56 combinations). */
  readonly all14Accents?: boolean;
  /** Verify representative 2 flavors x 4 accents (8 combinations); default is 2 combinations (latte/mauve + mocha/blue). */
  readonly multiAccent?: boolean;
  /** True when the upstream slug splits a `twitch.tv` overlay into `<slug>-twitch`. */
  readonly hasTwitchOverlaySplit?: boolean;
}

export interface WorkerCompileMessage {
  readonly mode: 'compile';
  readonly entries: readonly ManifestStyleEntry[];
  readonly computeZipStats: boolean;
  readonly outputDir?: string;
}

export interface WorkerVerifyMessage {
  readonly mode: 'verify';
  readonly targets: readonly VerifyTarget[];
  readonly stylesDir?: string;
}

export type WorkerTaskMessage = WorkerCompileMessage | WorkerVerifyMessage;

export interface WorkerCompileResult {
  readonly ok: true;
  readonly outcomes: readonly CompiledStyleOutcome[];
  readonly outcomesBySlug: Readonly<Record<string, readonly CompiledStyleOutcome[]>>;
}

export interface WorkerVerifyResult {
  readonly ok: true;
  readonly checks: number;
  readonly stylesVerified: number;
  readonly maxInstMs: number;
}

export interface WorkerErrorMessage {
  readonly ok: false;
  readonly error: string;
}
