/**
 * @artisan-forge/connectors — typed clients for every external service.
 *
 * Built on native `fetch` and `node:crypto` only, so this package has no
 * runtime dependencies beyond `@artisan-forge/core`. That keeps it importable
 * from a worker, a CLI, or a Next.js route handler without bundler
 * configuration, and makes the retry/rate-limit logic directly testable.
 */

export {
  ConnectorError,
  MissingCredentialError,
  isRetryableStatus,
  parseRetryAfter,
  type ConnectorName,
} from './errors.ts';

export {
  DEFAULT_RETRY,
  RateLimiter,
  pollUntil,
  requestJson,
  requestRaw,
  sleep,
  toBlob,
  type AttemptInfo,
  type RequestBody,
  type RequestOptions,
  type RetryPolicy,
} from './http.ts';

export {
  checkReadiness,
  loadConfig,
  requireAll,
  type ForgeConfig,
  type ReadinessReport,
} from './config.ts';

export {
  MemoryTokenPersistence,
  TokenStore,
  createPkcePair,
  exchangeCodeForTokens,
  refreshTokens,
  signState,
  verifyState,
  type OAuthTokens,
  type PkcePair,
  type TokenExchangeConfig,
  type TokenPersistence,
} from './oauth.ts';

export { FileTokenPersistence } from './file-tokens.ts';

export { deriveKey, open, seal, type SealedBox } from './envelope.ts';

export {
  SETTING_FIELDS,
  SettingsStore,
  maskSecret,
  validateSettings,
  type DescribedField,
  type FieldKind,
  type SettingField,
  type ValueSource,
} from './settings.ts';

export {
  describeSource,
  inspectStorage,
  onRailway,
  resolveDataDir,
  type BootRecord,
  type EnvLike,
  type PersistenceVerdict,
  type StorageReport,
  type StorageSource,
} from './volume.ts';

export { OpenAIImageClient, type GeneratedImage } from './openai/images.ts';

export {
  VisionClient,
  readImageDimensions,
  upgradeEtsyImageUrl,
  type DownloadedImage,
} from './openai/vision.ts';

export {
  CopywriterClient,
  checkDescriptionIntegrity,
  type CopyResult,
} from './copy/writer.ts';

export {
  CANVA_SCOPES,
  CanvaClient,
  type CanvaAsset,
  type CanvaDesign,
  type CanvaExportResult,
} from './canva/client.ts';

export {
  ETSY_SCOPES,
  EtsyClient,
  type EtsyListing,
  type EtsyListingFile,
  type EtsyListingImage,
  type PublishResult,
} from './etsy/client.ts';
