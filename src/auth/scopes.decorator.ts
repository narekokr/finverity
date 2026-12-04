import { SetMetadata } from '@nestjs/common';

export const SCOPES_KEY = 'required_scopes';

export const Scope = {
  CapacityRead: 'capacity:read',
  CapacityWrite: 'capacity:write',
} as const;
export type Scope = (typeof Scope)[keyof typeof Scope];

/** Declares the OAuth-style scopes a caller's token must carry to reach a handler. */
export const RequireScopes = (...scopes: Scope[]) => SetMetadata(SCOPES_KEY, scopes);
