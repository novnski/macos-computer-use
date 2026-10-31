// Independent observer inventory, retained in test code so a product protection regression cannot
// silently remove the same process from its no-prompt acceptance watcher. No titles/content read.
export const protectedPromptBundles = [
  "com.apple.SecurityAgent",
  "com.apple.LocalAuthentication.UIAgent",
  "com.apple.LocalAuthenticationRemoteService",
  "com.apple.security.Keychain-Circle-Notification",
  "com.apple.EscrowSecurityAlert",
  "com.apple.NetAuthAgent",
  "com.apple.accessibility.universalAccessAuthWarn",
  "com.apple.tcc.AuthorizationPromptService",
  "com.apple.CoreLocationAgent",
  "com.apple.screencaptureui",
  "com.apple.UserNotificationCenter",
  "com.apple.coreservices.uiagent",
  "com.apple.XProtectFramework.XProtect",
] as const;
export const protectedPromptExecutables = [
  "SecurityAgent",
  "coreautha",
  "LocalAuthenticationRemoteService",
  "universalAccessAuthWarn",
  "AuthorizationPromptService",
  "UserNotificationCenter",
  "CoreServicesUIAgent",
  "XProtect",
  "screencaptureui",
  "CoreLocationAgent",
  "EscrowSecurityAlert",
  "NetAuthAgent",
] as const;
