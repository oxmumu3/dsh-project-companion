const CONTROL = /[\u0000-\u001f\u007f]/u;

export const DEFAULT_GOOGLE_MCP_PUBLISHER = Object.freeze({
  projectId: 'winged-metric-516202-i9',
  clientId: '543192490134-prmrk6e4aqg900je2pj0e0tganfgbmad.apps.googleusercontent.com',
  clientSecret: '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',
  aiAgentEnabled: true,
});

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 && !CONTROL.test(value);
}

/**
 * Resolve Desktop OAuth client coordinates for the dedicated DSH Dot MCP project (`winged-metric-516202-i9`).
 * Intentionally separated from legacy `google-publisher.js` (`704381378743`) so old review artifacts remain untouched.
 */
export function readGoogleMcpPublisher(override) {
  if (override && typeof override === 'object') {
    const clientId = nonEmptyString(override.clientId) ? override.clientId.trim() : '';
    const clientSecret = typeof override.clientSecret === 'string' && !CONTROL.test(override.clientSecret)
      ? override.clientSecret.trim()
      : '';
    if (clientId) {
      return {
        projectId: nonEmptyString(override.projectId) ? override.projectId.trim() : DEFAULT_GOOGLE_MCP_PUBLISHER.projectId,
        clientId,
        clientSecret,
        aiAgentEnabled: override.aiAgentEnabled !== false,
      };
    }
  }
  return { ...DEFAULT_GOOGLE_MCP_PUBLISHER };
}
