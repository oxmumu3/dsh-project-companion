import z from '@deepseek-ai/schemastery';

// Native Configure owns credential entry and persistence. No chat/tool accepts these fields.
export const Config = z.object({
  desktopConversationSessionId: z.string().default('').description('继续上次桌面对话，由 Dot 自动保存；清空后可重新开始。').volatile(),
  desktopConversationSelectionVersion: z.union([0,1]).default(0).description('由你明确新建或选择桌面对话后保存；旧指针默认只作为历史候选。').volatile(),
  dotAppearance: z.union(['native','dot']).default('native').description('界面外观：native 保留原生外观，dot 使用可恢复的 Dot 主题').volatile(),
  googleWorkspaceModelProvider: z.string().default('').description('仅用于处理 Google Workspace 资料的隔离模型提供商（如绑定计费项目的 Paid Google Gemini API google、anthropic、openai、ollama；留空则自动选用已配置且端点已核验的不训练模型，绝不使用 DeepSeek）。').volatile(),
  googleWorkspaceModelId: z.string().default('').description('仅用于处理 Google Workspace 资料的隔离模型 ID（如 gemini-2.5-flash；留空则自动选用所选提供商的默认模型）。').volatile(),
  familyOwnerDelegation: z.boolean().default(false).description('允许已验证的家庭管家 Owner 使用本人现有 Dot 资料授权；默认关闭').volatile(),
  familyOwnerReminderEnabled: z.boolean().default(false).description('允许家庭管家使用同一提醒账本处理经验证的 Owner 单次提醒；默认关闭').volatile(),
  flomoToken: z.string().default('').role('secret').description('flomo MCP 访问令牌；仅用于你主动开启的只读查询').volatile(),
  didaToken: z.string().default('').role('secret').description('滴答清单 MCP API 口令；仅用于只读查询').volatile(),
  flomoOAuthCredentials: z.string().default('').role('secret').description('flomo 账号授权后自动保存；清空可移除本机连接').volatile(),
  didaOAuthCredentials: z.string().default('').role('secret').description('滴答清单账号授权后自动保存；清空可移除本机连接').volatile(),
  googleWorkspaceMcpAccounts: z.string().default('').role('secret').description('Google Workspace MCP 多账号连接（刷新令牌经本机钥匙串加密保存）').volatile(),
  googleSuiteOAuthCredentials: z.string().default('').role('secret').description('Google 三件套账号授权后自动保存；只保留本机连接，不在聊天中展示').volatile(),
  googleCalendarOAuthCredentials: z.string().default('').role('secret').description('Google 日历独立授权后自动保存；清空可移除日历连接').volatile(),
  googleClientId: z.string().default('').description('你自己的 Google Desktop OAuth Client ID').volatile(),
  googleClientSecret: z.string().default('').role('secret').description('Google Desktop OAuth Client Secret').volatile(),
  googleRefreshToken: z.string().default('').role('secret').description('Google 授权后由本插件保存；也可在此清除连接').volatile(),
});

const FIELDS = ['flomoToken', 'didaToken', 'flomoOAuthCredentials', 'didaOAuthCredentials', 'googleWorkspaceMcpAccounts', 'googleCalendarOAuthCredentials', 'googleSuiteOAuthCredentials', 'googleClientId', 'googleClientSecret', 'googleRefreshToken'];

/** Read only this plugin's credential fields; never persist, log or inspect other entries. */
export function readContextConfig(config) {
  try {
    return Object.fromEntries(FIELDS.map((field) => {
      const ref = config?.[field];
      const value = ref && typeof ref.get === 'function' ? ref.get() : ref;
      const limit = field === 'googleWorkspaceMcpAccounts'
        ? 262144
        : ['googleSuiteOAuthCredentials', 'googleCalendarOAuthCredentials'].includes(field)
          ? 65536
          : field.endsWith('OAuthCredentials')
            ? 32768
            : 16384;
      if (value !== undefined && (typeof value !== 'string' || value.length > limit)) throw new Error();
      return [field, value ?? ''];
    }));
  } catch { throw new Error('Context 连接配置无效，请在原生插件设置中检查。'); }
}

/** Read non-secret Google Workspace isolated model selection fields. */
export function readGoogleWorkspaceModelConfig(config) {
  const readField = (field) => {
    const ref = config?.[field];
    const value = ref && typeof ref.get === 'function' ? ref.get() : ref;
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string') throw new Error('Google Workspace 隔离模型配置无效。');
    const trimmed = value.trim();
    if (trimmed.length > 200) throw new Error('Google Workspace 隔离模型配置过长。');
    return trimmed;
  };
  return {
    googleWorkspaceModelProvider: readField('googleWorkspaceModelProvider'),
    googleWorkspaceModelId: readField('googleWorkspaceModelId'),
  };
}

export default Config;
