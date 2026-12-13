export interface SandboxProfileValidation {
  profile: unknown
  profileDigest: string
  enforcement: 'unavailable'
}

export declare function validateSandboxProfile(profileJson: string): string
export declare function nativeBackendStatus(): 'unavailable'
export declare function cleanupMutationTemp(workspaceRoot: string, targetRelativePath: string, namespace: string): boolean
