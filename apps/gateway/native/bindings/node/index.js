import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const native = require('./index.node')

export const validateSandboxProfile = native.validateSandboxProfile
export const nativeBackendStatus = native.nativeBackendStatus
export const cleanupMutationTemp = native.cleanupMutationTemp
