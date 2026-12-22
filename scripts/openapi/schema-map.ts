import { z } from 'zod';
import {
  AttachmentListResponseSchema,
  AttachmentResponseSchema,
  CreateAttachmentRequestSchema,
  MAX_METADATA_JSON_LENGTH,
  MEDIA_MIME_RULES,
  MediaMetadataResponseSchema,
  MediaRawBodySchema,
  MediaUploadResponseSchema,
  ReorderAttachmentsRequestSchema,
} from '../../src/shared/schemas/media-v2.js';
import {
  CompleteDirectUploadRequestSchema,
  CreateDirectUploadRequestSchema,
  DirectUploadPartBodySchema,
  DirectUploadPartResponseSchema,
  DirectUploadSessionResponseSchema,
} from '../../src/shared/schemas/media-uploads-v2.js';
import {
  AdminAuditEntryListResponseSchema,
  AdminCommunityListResponseSchema,
  AdminCommunityResponseSchema,
  ClaimTokenIssuedResponseSchema,
  IssueClaimTokenRequestSchema,
  ProvisionCommunityRequestSchema,
  UpdateCommunityStatusRequestSchema,
} from '../../src/shared/schemas/admin.js';
import {
  AuthMeResponseSchema,
  AuthUserResponseSchema,
  LoginRequestSchema,
  PasswordChangeRequestSchema,
  PatchAuthMeRequestSchema,
  PreloginRequestSchema,
  PreloginResponseSchema,
} from '../../src/shared/schemas/auth.js';
import {
  RecoveryCodesRequestSchema,
  RecoveryCodesResponseSchema,
  RecoveryRedeemRequestSchema,
} from '../../src/shared/schemas/auth-recovery.js';
import {
  BootstrapClaimRequestSchema,
  BootstrapRequestSchema,
  BootstrapResponseSchema,
  BootstrapStatusResponseSchema,
} from '../../src/shared/schemas/bootstrap.js';
import { CommunityAuditEntriesListResponseSchema } from '../../src/shared/schemas/community-audit.js';
import {
  CreateCommunityExportRequestSchema,
  CreateCommunityExportResponseSchema,
} from '../../src/shared/schemas/community-export.js';
import {
  CommunityMapConfigResponseSchema,
  CommunityReadDetailResponseSchema,
  CommunityStoriesListResponseSchema,
  CommunityStoryDetailResponseSchema,
} from '../../src/shared/schemas/community-reads.js';
import {
  AdminErasuresListResponseSchema,
  CancelSovereigntyRequestSchema,
  CancelSovereigntyResponseSchema,
  CommunityErasureRequestSchema,
  CommunityErasureResponseSchema,
  CommunitySovereigntyStatusResponseSchema,
  CommunityWithdrawalRequestSchema,
  CommunityWithdrawalResponseSchema,
  PutCommunityStewardRequestSchema,
  PutCommunityStewardResponseSchema,
} from '../../src/shared/schemas/community-sovereignty.js';
import {
  ExploreCommunitiesListResponseSchema,
  ExploreCommunityDetailResponseSchema,
  ExplorePlaceDetailResponseSchema,
  ExploreStoriesListResponseSchema,
  ExploreStoryDetailResponseSchema,
} from '../../src/shared/schemas/explore.js';
import {
  HealthResponseSchema,
  ReadyResponseSchema,
} from '../../src/shared/schemas/health.js';
import {
  CreatePlaceRequestSchema,
  CreateSpeakerRequestSchema,
  PatchCommunityRequestSchema,
  PatchCommunityResponseSchema,
  PatchPlaceRequestSchema,
  PatchSpeakerRequestSchema,
  PlaceWriteResponseSchema,
  PutCommunityMapConfigRequestSchema,
  PutCommunityMapConfigResponseSchema,
  SpeakerWriteResponseSchema,
} from '../../src/shared/schemas/community-writes.js';
import {
  ALLOWED_CSV_MIME_TYPES,
  ImportManifestDetailResponseSchema,
  ImportManifestListResponseSchema,
  ImportPreviewRequestSchema,
} from '../../src/shared/schemas/imports.js';
import {
  PublicCommunitiesListResponseSchema,
  PublicCommunityDetailResponseSchema,
} from '../../src/shared/schemas/public-communities.js';
import {
  DEFAULT_PUBLIC_PAGE_LIMIT,
  MAX_PUBLIC_PAGE_LIMIT,
  PublicPlaceDetailResponseSchema,
  PublicPlacesListResponseSchema,
  PublicSpeakerDetailResponseSchema,
  PublicSpeakersListResponseSchema,
  PublicStoriesListResponseSchema,
  PublicStoryDetailResponseSchema,
} from '../../src/shared/schemas/public-content.js';
import { MAX_DATABASE_ID } from '../../src/shared/types/public.js';
import {
  CreateExternalMediaLinkRequestSchema,
  CreateStoryRequestSchema,
  ExternalMediaLinkWriteResponseSchema,
  ExternalMediaLinksListResponseSchema,
  PatchStoryRequestSchema,
  PutStoryPlacesRequestSchema,
  PutStorySpeakersRequestSchema,
  ReorderExternalMediaLinksRequestSchema,
  StoryWriteResponseSchema,
} from '../../src/shared/schemas/story-writes.js';
import {
  AdminLoginCodeResponseSchema,
  AdminPasswordResetRequestSchema,
  CreateManagedUserRequestSchema,
  DeviceSessionListResponseSchema,
  ManagedUserListResponseSchema,
  ManagedUserResponseSchema,
  PatchManagedUserRequestSchema,
} from '../../src/shared/schemas/users-admin.js';

/**
 * Body schemas per route (#148). A route absent here is still emitted with
 * method, path, auth and status codes, but the ratchet in
 * tests/openapi/v2-contract-drift.test.ts fails when a 2xx JSON operation
 * has no response schema (binary downloads and 204s excepted). Add an entry
 * when a route gains a zod schema; the generated document then changes and
 * `npm run openapi:generate` must be re-run.
 */
export interface RouteOperationParameter {
  name: string;
  in: 'query' | 'header';
  required: boolean;
  description?: string;
  schema: Record<string, unknown>;
}

export interface RouteSchemas {
  request?: z.ZodType;
  response?: z.ZodType;
  /** Media types keying `requestBody.content`; defaults to JSON. */
  requestContentTypes?: readonly string[];
  /**
   * Multipart part encodings keyed by property name (OpenAPI Encoding
   * Object), emitted as `requestBody.content[<type>].encoding`.
   */
  requestEncoding?: Record<string, { contentType: string }>;
  /** Query/header parameters beyond the path parameters the generator adds. */
  parameters?: readonly RouteOperationParameter[];
}

// Finite decimal number as accepted in the comma-separated spatial
// query values (`bbox`/`near` in public-content.service.ts parsers).
const SPATIAL_NUMBER = '-?\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?';
const bboxPattern = `^${SPATIAL_NUMBER}(?:,${SPATIAL_NUMBER}){3}$`;
const nearPattern = `^${SPATIAL_NUMBER}(?:,${SPATIAL_NUMBER}){2}$`;

export const SCHEMA_MAP: Record<string, RouteSchemas> = {
  'GET /health': { response: HealthResponseSchema },
  'GET /ready': { response: ReadyResponseSchema },
  'GET /explore/communities': {
    response: ExploreCommunitiesListResponseSchema,
  },
  'GET /explore/communities/:slug': {
    response: ExploreCommunityDetailResponseSchema,
  },
  'GET /explore/communities/:slug/stories': {
    response: ExploreStoriesListResponseSchema,
  },
  'GET /explore/communities/:slug/stories/:storyId': {
    response: ExploreStoryDetailResponseSchema,
  },
  'GET /explore/communities/:slug/places/:placeId': {
    response: ExplorePlaceDetailResponseSchema,
  },
  'GET /v2/media/:id/metadata': {
    response: MediaMetadataResponseSchema,
  },
  'GET /v2/admin/erasures': {
    response: AdminErasuresListResponseSchema,
  },
  'POST /v2/auth/prelogin': {
    request: PreloginRequestSchema,
    response: PreloginResponseSchema,
  },
  'POST /v2/auth/login': {
    request: LoginRequestSchema,
    response: AuthUserResponseSchema,
  },
  // Logout and revoke take no body and answer 204 with no content, so they
  // document no request or success-response schema.
  'GET /v2/auth/me': { response: AuthMeResponseSchema },
  'PATCH /v2/auth/me': {
    request: PatchAuthMeRequestSchema,
    response: AuthUserResponseSchema,
  },
  'POST /v2/auth/password': {
    request: PasswordChangeRequestSchema,
    response: AuthUserResponseSchema,
  },
  'POST /v2/media/uploads': {
    request: CreateDirectUploadRequestSchema,
    response: DirectUploadSessionResponseSchema,
  },
  'POST /v2/media/uploads/:id/complete': {
    request: CompleteDirectUploadRequestSchema,
    response: MediaUploadResponseSchema,
  },
  // Presign (`POST /v2/media/uploads/:id/parts/presign`) takes no body: it
  // re-issues the session's part targets, answered with the same session
  // schema documented on the create route above.
  'POST /v2/media/uploads/:id/parts/presign': {
    response: DirectUploadSessionResponseSchema,
  },
  'PUT /v2/media/uploads/:id/parts/:partNumber': {
    request: DirectUploadPartBodySchema,
    requestContentTypes: ['application/octet-stream'],
    response: DirectUploadPartResponseSchema,
    parameters: [
      {
        name: 'Content-Length',
        in: 'header',
        required: true,
        description: 'Exact part size from the part target',
        schema: { type: 'integer', minimum: 1 },
      },
      {
        name: 'x-amz-checksum-sha256',
        in: 'header',
        required: true,
        description:
          'Base64-encoded part SHA-256, exactly as given in the part target headers',
        schema: { type: 'string' },
      },
    ],
  },
  'POST /v2/auth/recovery-codes': {
    request: RecoveryCodesRequestSchema,
    response: RecoveryCodesResponseSchema,
  },
  'POST /v2/auth/recovery/redeem': {
    request: RecoveryRedeemRequestSchema,
    response: AuthUserResponseSchema,
  },
  'GET /v2/bootstrap': { response: BootstrapStatusResponseSchema },
  'POST /v2/bootstrap': {
    request: BootstrapRequestSchema,
    response: BootstrapResponseSchema,
  },
  'POST /v2/bootstrap/claim': {
    request: BootstrapClaimRequestSchema,
    response: BootstrapResponseSchema,
  },
  'GET /v2/public/communities': {
    response: PublicCommunitiesListResponseSchema,
  },
  'GET /v2/public/communities/:slug': {
    response: PublicCommunityDetailResponseSchema,
  },
  'GET /v2/public/communities/:slug/stories': {
    response: PublicStoriesListResponseSchema,
  },
  'GET /v2/public/communities/:slug/stories/:storyId': {
    response: PublicStoryDetailResponseSchema,
  },
  'GET /v2/public/communities/:slug/places': {
    response: PublicPlacesListResponseSchema,
    parameters: [
      {
        name: 'bbox',
        in: 'query',
        required: false,
        description:
          'Comma-separated bounding box `minLon,minLat,maxLon,maxLat` ' +
          '(west,south,east,north): longitudes in degrees in [-180, 180], ' +
          'latitudes in degrees in [-90, 90], with minLat <= maxLat. ' +
          'minLon > maxLon crosses the antimeridian. ' +
          'Example: `-60.1,-3.4,-59.9,-2.9`',
        schema: { type: 'string', pattern: bboxPattern },
      },
      {
        name: 'near',
        in: 'query',
        required: false,
        description:
          'Comma-separated proximity filter `lat,lon,radiusKm`: latitude ' +
          'in degrees in [-90, 90], longitude in degrees in [-180, 180], ' +
          'radius in kilometres with 0 < radiusKm <= 20050. ' +
          'Example: `10,180,100`',
        schema: { type: 'string', pattern: nearPattern },
      },
      {
        name: 'limit',
        in: 'query',
        required: false,
        description: `Page size (default ${DEFAULT_PUBLIC_PAGE_LIMIT})`,
        schema: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_PUBLIC_PAGE_LIMIT,
          default: DEFAULT_PUBLIC_PAGE_LIMIT,
        },
      },
      {
        name: 'offset',
        in: 'query',
        required: false,
        description: 'Zero-based page offset (default 0)',
        schema: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_DATABASE_ID,
          default: 0,
        },
      },
    ],
  },
  'GET /v2/public/communities/:slug/places/:placeId': {
    response: PublicPlaceDetailResponseSchema,
  },
  'GET /v2/public/communities/:slug/speakers': {
    response: PublicSpeakersListResponseSchema,
  },
  'GET /v2/public/communities/:slug/speakers/:speakerId': {
    response: PublicSpeakerDetailResponseSchema,
  },
  'GET /v2/community': { response: CommunityReadDetailResponseSchema },
  'PATCH /v2/community': {
    request: PatchCommunityRequestSchema,
    response: PatchCommunityResponseSchema,
  },
  'GET /v2/community/map-config': {
    response: CommunityMapConfigResponseSchema,
  },
  'PUT /v2/community/map-config': {
    request: PutCommunityMapConfigRequestSchema,
    response: PutCommunityMapConfigResponseSchema,
  },
  'GET /v2/stories': { response: CommunityStoriesListResponseSchema },
  'GET /v2/stories/:id': { response: CommunityStoryDetailResponseSchema },
  'POST /v2/stories': {
    request: CreateStoryRequestSchema,
    response: StoryWriteResponseSchema,
  },
  'PATCH /v2/stories/:id': {
    request: PatchStoryRequestSchema,
    response: StoryWriteResponseSchema,
  },
  'PUT /v2/stories/:id/places': {
    request: PutStoryPlacesRequestSchema,
    response: StoryWriteResponseSchema,
  },
  'PUT /v2/stories/:id/speakers': {
    request: PutStorySpeakersRequestSchema,
    response: StoryWriteResponseSchema,
  },
  'POST /v2/stories/:id/external-links': {
    request: CreateExternalMediaLinkRequestSchema,
    response: ExternalMediaLinkWriteResponseSchema,
  },
  'PATCH /v2/stories/:id/external-links/reorder': {
    request: ReorderExternalMediaLinksRequestSchema,
    response: ExternalMediaLinksListResponseSchema,
  },
  // Authenticated community reads reuse the public place/speaker
  // projections (community-reads.service.ts validates with the same zod
  // schemas the public routes use).
  'GET /v2/places': {
    response: PublicPlacesListResponseSchema,
    parameters: [
      {
        name: 'search',
        in: 'query',
        required: false,
        description:
          'Matches name, description text, region or type of place. Case-insensitive, accent-sensitive Unicode substring ' +
          'match (NFC); `%` and `_` are literal. At most one value.',
        schema: { type: 'string', maxLength: 500 },
      },
    ],
  },
  'GET /v2/places/:id': { response: PublicPlaceDetailResponseSchema },
  'GET /v2/speakers': {
    response: PublicSpeakersListResponseSchema,
    parameters: [
      {
        name: 'search',
        in: 'query',
        required: false,
        description:
          'Matches name or affiliation. Case-insensitive, accent-sensitive Unicode substring ' +
          'match (NFC); `%` and `_` are literal. At most one value.',
        schema: { type: 'string', maxLength: 500 },
      },
    ],
  },
  'GET /v2/speakers/:id': { response: PublicSpeakerDetailResponseSchema },
  'POST /v2/places': {
    request: CreatePlaceRequestSchema,
    response: PlaceWriteResponseSchema,
  },
  'PATCH /v2/places/:id': {
    request: PatchPlaceRequestSchema,
    response: PlaceWriteResponseSchema,
  },
  'POST /v2/speakers': {
    request: CreateSpeakerRequestSchema,
    response: SpeakerWriteResponseSchema,
  },
  'PATCH /v2/speakers/:id': {
    request: PatchSpeakerRequestSchema,
    response: SpeakerWriteResponseSchema,
  },
  'GET /v2/imports': { response: ImportManifestListResponseSchema },
  'GET /v2/imports/:id': { response: ImportManifestDetailResponseSchema },
  'DELETE /v2/imports/:id': { response: ImportManifestDetailResponseSchema },
  'POST /v2/imports/preview': {
    request: ImportPreviewRequestSchema,
    requestContentTypes: ['multipart/form-data'],
    // The CSV and media parts are binary, so without an encoding the
    // OpenAPI default (`application/octet-stream`) would be sent — and
    // rejected by the imports service (400 'Unsupported CSV Content-Type'
    // for `file`; `validateMediaHeaderBytes` rejects unlisted media types
    // for `media`). Declare every content type the service accepts for
    // each part, derived from the same shared constants the server uses.
    requestEncoding: {
      file: { contentType: [...ALLOWED_CSV_MIME_TYPES].join(', ') },
      media: { contentType: Object.keys(MEDIA_MIME_RULES).join(', ') },
    },
    response: ImportManifestDetailResponseSchema,
  },
  // Commit (`POST /v2/imports/:id/commit`) takes no body: it acts on the
  // previewed manifest id only, and answers the detail schema above.
  'POST /v2/imports/:id/commit': {
    response: ImportManifestDetailResponseSchema,
  },
  'POST /v2/community/export': {
    request: CreateCommunityExportRequestSchema,
    response: CreateCommunityExportResponseSchema,
  },
  'GET /v2/community/sovereignty': {
    response: CommunitySovereigntyStatusResponseSchema,
  },
  'PUT /v2/community/steward': {
    request: PutCommunityStewardRequestSchema,
    response: PutCommunityStewardResponseSchema,
  },
  'POST /v2/community/withdrawal': {
    request: CommunityWithdrawalRequestSchema,
    response: CommunityWithdrawalResponseSchema,
  },
  'POST /v2/community/erasure': {
    request: CommunityErasureRequestSchema,
    response: CommunityErasureResponseSchema,
  },
  'POST /v2/community/sovereignty/cancel': {
    request: CancelSovereigntyRequestSchema,
    response: CancelSovereigntyResponseSchema,
  },
  'GET /v2/community/audit-entries': {
    response: CommunityAuditEntriesListResponseSchema,
  },
  'GET /v2/admin/communities': { response: AdminCommunityListResponseSchema },
  'POST /v2/admin/communities': {
    request: ProvisionCommunityRequestSchema,
    response: AdminCommunityResponseSchema,
  },
  'POST /v2/admin/communities/:id/claim-tokens': {
    request: IssueClaimTokenRequestSchema,
    response: ClaimTokenIssuedResponseSchema,
  },
  'PATCH /v2/admin/communities/:id/status': {
    request: UpdateCommunityStatusRequestSchema,
    response: AdminCommunityResponseSchema,
  },
  'GET /v2/admin/audit-entries': {
    response: AdminAuditEntryListResponseSchema,
  },
  'GET /v2/users': { response: ManagedUserListResponseSchema },
  'GET /v2/users/:id': { response: ManagedUserResponseSchema },
  'GET /v2/users/:id/sessions': {
    response: DeviceSessionListResponseSchema,
  },
  'POST /v2/users': {
    request: CreateManagedUserRequestSchema,
    response: ManagedUserResponseSchema,
  },
  'PATCH /v2/users/:id': {
    request: PatchManagedUserRequestSchema,
    response: ManagedUserResponseSchema,
  },
  // Password reset answers 204 with no content (see generate.ts).
  'POST /v2/users/:id/password-reset': {
    request: AdminPasswordResetRequestSchema,
  },
  // Login-code issue takes no body: the code is server-side entropy.
  'POST /v2/users/:id/login-codes': {
    response: AdminLoginCodeResponseSchema,
  },
  'POST /v2/attachments': {
    request: CreateAttachmentRequestSchema,
    response: AttachmentResponseSchema,
  },
  'PATCH /v2/attachments/reorder': {
    request: ReorderAttachmentsRequestSchema,
    response: AttachmentListResponseSchema,
  },
  // Raw-body upload: `Content-Type` is the declared media type the service
  // sniffs against, so the content types are the supported types themselves.
  'POST /v2/media': {
    request: MediaRawBodySchema,
    requestContentTypes: Object.keys(MEDIA_MIME_RULES),
    response: MediaUploadResponseSchema,
    parameters: [
      {
        name: 'filename',
        in: 'query',
        required: true,
        description:
          'Original filename; its extension must match the declared Content-Type',
        schema: { type: 'string', minLength: 1 },
      },
      {
        name: 'role',
        in: 'query',
        required: false,
        description:
          "Only 'user_photo' may bind on this route; other roles use POST /v2/attachments",
        schema: { type: 'string' },
      },
      {
        name: 'ownerType',
        in: 'query',
        required: false,
        description: "Only 'user' (together with role=user_photo)",
        schema: { type: 'string' },
      },
      {
        name: 'ownerId',
        in: 'query',
        required: false,
        schema: { type: 'string', pattern: '^[0-9]+$' },
      },
      {
        name: 'metadata',
        in: 'query',
        required: false,
        description: 'JSON string of file metadata',
        schema: { type: 'string', maxLength: MAX_METADATA_JSON_LENGTH },
      },
      {
        name: 'x-content-sha256',
        in: 'header',
        required: true,
        description: '64-character hex SHA-256 of the raw body bytes',
        schema: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' },
      },
      {
        name: 'Content-Length',
        in: 'header',
        required: false,
        description:
          'Required on Workers (411 without it); on Node the streamed length is checked instead',
        schema: { type: 'integer', minimum: 0 },
      },
    ],
  },
};
