/**
 * DSH Dot Muse desktop views.
 * Pure React.createElement components consuming `buildMuseViewModel`.
 */
import {version} from '../../package.json';
import {groupSessionsByStatus, MEMORY_BUCKETS, TRAIT_PRESETS} from './muse-model.js';

export function createMuseViews(React) {
  const h = React.createElement;

  function cleanPlainMarkdown(raw) {
    let text = String(raw || '').replace(/\r\n/g, '\n').replace(/\n+/g, ' ');
    text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1');
    text = text.replace(/`([^`]+)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1').replace(/\*([^*\n]+)\*/g, '$1');
    text = text.replace(/(?:^|\s)#{1,6}\s*/g, ' ');
    // Strip dangling unmatched markdown markers at truncation boundaries
    text = text.replace(/\*\*+/g, '').replace(/__+/g, '').replace(/`+/g, '');
    text = text.replace(/\s+/g, ' ').trim();
    return text;
  }

  function lastUnclosedParenIndex(text) {
    const opens = [];
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '(' || ch === '（') opens.push(i);
      else if ((ch === ')' || ch === '）') && opens.length > 0) opens.pop();
    }
    return opens.length > 0 ? opens[0] : -1;
  }

  function cleanRoutineSummary(routine) {
    const raw = (routine?.summary && String(routine.summary).trim()) || String(routine?.instruction || '');
    let text = cleanPlainMarkdown(raw);
    const sched = String(routine?.scheduleLabel || '').trim();
    if (sched && text.startsWith(sched)) {
      text = text.slice(sched.length).replace(/^[\s·：:-]+/, '');
    }
    const cutMarkers = [': 1)', '：1)', ' 1) ', '。步骤', '步骤 1', '步骤1', '"/Users/', '/Users/', 'PATH=', 'python3 ', 'npm ', '; ', '不发任何消息'];
    let cutAt = text.length;
    for (const marker of cutMarkers) {
      const idx = text.indexOf(marker);
      if (idx >= 0 && idx < cutAt) cutAt = idx;
    }
    text = text.slice(0, cutAt);
    const unclosedAt = lastUnclosedParenIndex(text);
    if (unclosedAt >= 0) text = text.slice(0, unclosedAt);
    text = text.replace(/[：:，,;；。.\s]+$/u, '').trim();
    if (!text || text.includes('/Users/') || text.includes('PATH=') || text.length > 48) return '';
    return text;
  }

  function cleanRoutineReceipt(raw) {
    const cleaned = cleanPlainMarkdown(raw)
      .replace(/[✅☑️✓✔]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned || /无新变化|已保持安静|没有需要提醒的事项/.test(cleaned)) return '';
    return cleaned;
  }

  function MuseColophonFooter({tab}) {
    const stageClass = tab === 'today' ? 'muse-stage' : 'muse-stage-narrow';
    return h('footer', {className: `${stageClass} muse-colophon`, 'data-muse-colophon': true},
      h('span', {className: 'muse-colophon-meta'}, `DSH Dot v${version} · MIT 开源`),
      h('nav', {className: 'muse-colophon-links', 'aria-label': '项目公开链接'},
        h('a', {className: 'muse-colophon-link', href: 'https://github.com/oxmumu3/dsh-project-companion', target: '_blank', rel: 'noopener noreferrer'}, 'GitHub 开源页'),
        h('span', {'aria-hidden': true}, '·'),
        h('a', {className: 'muse-colophon-link', href: 'https://github.com/oxmumu3/dsh-project-companion/releases', target: '_blank', rel: 'noopener noreferrer'}, '更新日志'),
        h('span', {'aria-hidden': true}, '·'),
        h('a', {className: 'muse-colophon-link', href: 'https://github.com/oxmumu3/dsh-project-companion/issues', target: '_blank', rel: 'noopener noreferrer'}, '问题反馈')));
  }

  function MuseTopbar({tab, onTab, model, onOpenSettings, onOpenBrief, onOpenMobilePair}) {
    const tabs = [
      {id: 'today', label: '今天'},
      {id: 'threads', label: model.v10 ? '在办' : '脉络'},
      {id: 'memory', label: '记忆'},
      {id: 'connections', label: '连接'},
    ];
    const wsCount = model.mountedWorkspaces?.length || model.today?.dots?.length || 0;
    const mobilePaired = model.mobile?.paired === true;
    const statusText = wsCount > 0
      ? `已连 · ${wsCount} 个已授权工作区`
      : (mobilePaired ? '已连 · 本地工作台' : '本地工作台 · 连手机');

    return h('header', {className: 'muse-topbar'},
      h('div', {className: 'muse-topbar-inner'},
        h('div', {className: 'muse-topbar-start'},
          h('div', {className: 'muse-brand'},
            h('span', {className: 'muse-brand-wordmark'}, 'Dot', h('span', {className: 'muse-brand-dot-accent'}, '.'))),
          h('nav', {className: 'muse-nav', 'aria-label': 'Dot 视图切换'},
            ...tabs.map(item => h('button', {
              key: item.id,
              type: 'button',
              className: `muse-nav-btn${tab === item.id ? ' active' : ''}`,
              'data-muse-tab': item.id,
              'aria-current': tab === item.id ? 'page' : undefined,
              onClick: () => onTab?.(item.id),
            }, item.label)))),
        h('div', {className: 'muse-topbar-right'},
          h('button', {
            type: 'button',
            className: 'muse-topbar-status-btn',
            'data-muse-open-mobile-pair': true,
            title: '管理手机配对与设备连接',
            'aria-label': statusText,
            onClick: () => onOpenMobilePair?.(true),
          },
            h('span', {className: `muse-status-dot ${wsCount > 0 || mobilePaired ? 'ok' : 'info'}`}),
            h('span', {className: 'muse-topbar-status-text'}, statusText)))));
  }

  function MuseBriefDialog({open, model, onClose, onAsk}) {
    const dialogRef = React.useRef(null);
    React.useEffect(() => {
      const el = dialogRef.current;
      if (!el) return;
      if (open && !el.open) {
        if (typeof el.showModal === 'function') el.showModal();
        else el.setAttribute('open', '');
      } else if (!open && el.open) {
        if (typeof el.close === 'function') el.close();
        else el.removeAttribute('open');
      }
    }, [open]);

    const lastDigest = model.digest?.lastDigest;
    const workspaceBrief = !model.sample ? model.workspaceBrief : null;
    const previewLines = [];
    if (lastDigest?.text) {
      previewLines.push(lastDigest.text);
    } else if (workspaceBrief?.text) {
      previewLines.push(`【工作区初见简报 · 已读懂 ${workspaceBrief.workspaceCount || workspaceBrief.workspaces?.length || 0} 个工作区】`);
      previewLines.push('');
      previewLines.push(workspaceBrief.text);
      previewLines.push('');
      previewLines.push(`提示：还没有连接外部日历/邮箱前，Dot 也能只读梳理你勾选的工作区；每天 ${model.digest.dailyTime} 定时简报可在「连接」页调整。`);
    } else {
      previewLines.push(`【试看预览 · 预计每天 ${model.digest.dailyTime}（${model.digest.timeZone}）生成】`);
      previewLines.push('');
      if (model.today.urgent.length > 0) {
        previewLines.push(`• 等你拍板的工作区事项（${model.today.urgent.length} 件）：先看「${model.today.urgent[0].title}」。`);
      } else {
        previewLines.push(`• 工作区动态：已关注 ${model.today.dots.length} 个本地项目目录，暂没有阻塞。`);
      }
      if (model.mode === 'synergy') {
        previewLines.push(`• SuperAgent 协同：${model.superagent.counts.inReview} 项待验收，${model.superagent.counts.inProgress} 项正在推进。`);
      }
      if (model.events.length > 0) {
        previewLines.push(`• 今日日程（${model.events.length} 场）：首场 ${model.events[0].timeText}「${model.events[0].title}」。`);
      } else {
        previewLines.push('• 今日日程：主日历暂未读到今天的新安排。');
      }
      if (model.today.promises.length > 0) {
        previewLines.push(`• 答应过的事（${model.today.promises.length} 项）：例如「${model.today.promises[0].what}」。`);
      }
      previewLines.push('');
      previewLines.push('提示：真实定时早报会在设定时刻由你授权的来源汇总后呈现，没有内容时保持安静。');
    }

    return h('dialog', {
      ref: dialogRef,
      className: 'muse-dialog',
      closedby: 'any',
      'data-muse-brief-dialog': true,
      onClose: () => onClose?.(),
      onCancel: event => {
        event.preventDefault();
        onClose?.();
      },
    },
      h('header', {className: 'muse-dialog-head'},
        h('div', null,
          h('h2', {className: 'muse-dialog-title'}, lastDigest?.text ? '最近一份早报' : workspaceBrief?.text ? '工作区初见简报' : '今天的第一份早报 · 试看'),
          h('p', {className: 'muse-sheet-sub'}, lastDigest?.at ? `整理时间：${lastDigest.at}` : workspaceBrief?.text ? `已只读梳理 ${workspaceBrief.workspaceCount || workspaceBrief.workspaces?.length || 0} 个工作区` : `节律设定：每天 ${model.digest.dailyTime}`)),
        h('button', {
          type: 'button',
          className: 'muse-btn-outline',
          'data-muse-dialog-close': true,
          onClick: () => onClose?.(),
        }, '关闭')),
      h('div', {className: 'muse-dialog-body'}, previewLines.join('\n')),
      h('footer', {className: 'muse-dialog-foot'},
        h('span', {className: 'muse-section-note'}, model.digest.deliveryMode === 'silent_pull' ? '当前设为静音，只在你主动点开时展示' : `投递习惯：${model.digest.dailyTime}`),
        h('button', {
          type: 'button',
          className: 'muse-btn-primary',
          onClick: () => {
            onClose?.();
            onAsk?.('对照今天早报和手头的安排，帮我定一下先做哪两件？');
          },
        }, '带进对话接着聊')));
  }

  function MuseMobilePairDialog({open, pair, loading = false, busy = false, onClose, onRotate}) {
    const dialogRef = React.useRef(null);
    const [copiedPin, setCopiedPin] = React.useState(false);
    const [platform, setPlatform] = React.useState('ios');
    const [alreadyInstalled, setAlreadyInstalled] = React.useState(false);

    React.useEffect(() => {
      const el = dialogRef.current;
      if (!el) return;
      if (open && !el.open) {
        if (typeof el.showModal === 'function') el.showModal();
        else el.setAttribute('open', '');
      } else if (!open && el.open) {
        if (typeof el.close === 'function') el.close();
        else el.removeAttribute('open');
      }
      if (!open) {
        setCopiedPin(false);
        setAlreadyInstalled(false);
      }
    }, [open]);

    const expLabel = React.useMemo(() => {
      if (!pair?.expiresAt || !Number.isFinite(pair.expiresAt)) return '15 分钟内有效';
      try {
        return `${new Intl.DateTimeFormat('zh-CN', {hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(new Date(pair.expiresAt))} 前有效`;
      } catch {
        return '15 分钟内有效';
      }
    }, [pair?.expiresAt]);

    const handleCopyPin = () => {
      if (!pair?.pin) return;
      try {
        void navigator.clipboard?.writeText?.(pair.pin);
        setCopiedPin(true);
        setTimeout(() => setCopiedPin(false), 1800);
      } catch {
        // Ignore clipboard errors in restricted contexts
      }
    };

    const downloadQr = platform === 'ios' ? pair?.iosDownloadQr : pair?.androidDownloadQr;
    const downloadUrl = platform === 'ios'
      ? (pair?.iosDownloadUrl || 'https://apps.apple.com/app/id6835137129')
      : (pair?.androidDownloadUrl || 'https://github.com/oxmumu3/dsh-project-companion/releases/latest');

    return h('dialog', {
      ref: dialogRef,
      className: 'muse-dialog muse-mobile-pair-dialog',
      closedby: 'any',
      'data-muse-mobile-dialog': true,
      onClose: () => onClose?.(),
      onCancel: event => {
        event.preventDefault();
        onClose?.();
      },
    },
      h('header', {className: 'muse-dialog-head'},
        h('div', null,
          h('h2', {className: 'muse-dialog-title'}, '把 Dot 装进手机（iOS / Android）'),
          h('p', {className: 'muse-sheet-sub'}, pair?.deviceName ? `${pair.deviceName} · 同一 Wi-Fi 与离开 Wi-Fi 自动切换直连` : '无需账号 · 支持 iOS 与 Android')),
        h('button', {
          type: 'button',
          className: 'muse-btn-outline',
          'data-muse-mobile-close': true,
          onClick: () => onClose?.(),
        }, '关闭')),
      h('div', {className: 'muse-dialog-body muse-pair-dialog-body'},
        loading && !pair
          ? h('p', {className: 'muse-pair-loading'}, '正在生成 6 位动态配对码与二维码…')
          : pair
            ? h('div', {className: 'muse-pair-dual-grid'},
              h('section', {className: `muse-pair-step-col${alreadyInstalled ? ' is-dimmed' : ''}`, 'aria-label': '第一步：下载手机端'},
                h('div', {className: 'muse-pair-step-head'},
                  h('h3', {className: 'muse-pair-step-title'}, '① 还没装手机 App？先扫这里下载')),
                h('div', {className: 'muse-platform-tabs', role: 'tablist', 'aria-label': '选择手机平台'},
                  h('button', {
                    type: 'button',
                    role: 'tab',
                    'aria-selected': platform === 'ios',
                    'data-muse-download-platform': 'ios',
                    className: `muse-platform-tab${platform === 'ios' ? ' active' : ''}`,
                    onClick: () => setPlatform('ios'),
                  }, 'iOS · App Store'),
                  h('button', {
                    type: 'button',
                    role: 'tab',
                    'aria-selected': platform === 'android',
                    'data-muse-download-platform': 'android',
                    className: `muse-platform-tab${platform === 'android' ? ' active' : ''}`,
                    onClick: () => setPlatform('android'),
                  }, 'Android · 直装 APK')),
                h('div', {className: 'muse-download-qr-wrap', 'data-muse-download-qr': platform},
                  downloadQr?.qrPathD
                    ? h('div', {className: 'muse-download-qr-box'},
                      h('svg', {
                        viewBox: downloadQr.qrViewBox || '0 0 64 64',
                        className: 'muse-pair-qr-svg',
                        role: 'img',
                        'aria-label': platform === 'ios' ? 'iPhone App Store 下载二维码' : 'Android 直装 APK 下载二维码',
                      },
                        h('rect', {width: '100%', height: '100%', fill: 'var(--dot-qr-surface)'}),
                        h('path', {d: downloadQr.qrPathD, stroke: 'transparent', fill: 'var(--dot-qr-ink)'})))
                    : h('p', {className: 'muse-pair-qr-caption'}, downloadUrl),
                  h('p', {className: 'muse-pair-qr-caption'},
                    platform === 'ios'
                      ? '用 iPhone 相机扫码直达 App Store'
                      : '用手机浏览器扫码下载官方签名 APK（无需 Google Play）')),
                h('label', {className: 'muse-installed-toggle'},
                  h('input', {
                    type: 'checkbox',
                    'data-muse-mobile-installed-toggle': true,
                    checked: alreadyInstalled,
                    onChange: event => setAlreadyInstalled(event.target.checked),
                  }),
                  h('span', null, '我手机已装好 DSH Dot'))),
              h('section', {className: 'muse-pair-step-col', 'aria-label': '第二步：扫码或输码连上电脑'},
                h('div', {className: 'muse-pair-step-head'},
                  h('h3', {className: 'muse-pair-step-title'}, '② 用手机扫码或输码连接')),
                h('div', {className: 'muse-pair-layout'},
                  h('div', {className: 'muse-pair-qr-col'},
                    h('div', {className: 'muse-pair-qr-box', 'data-muse-mobile-qr': true},
                      h('svg', {
                        viewBox: pair.qrViewBox || '0 0 64 64',
                        className: 'muse-pair-qr-svg',
                        role: 'img',
                        'aria-label': '手机 DSH Dot 扫码配对二维码',
                      },
                        h('rect', {width: '100%', height: '100%', fill: 'var(--dot-qr-surface)'}),
                        h('path', {d: pair.qrPathD || '', stroke: 'transparent', fill: 'var(--dot-qr-ink)'}))),
                    h('p', {className: 'muse-pair-qr-caption'}, '在手机点「扫码」对准二维码，或输入右侧 6 位数字')),
                  h('div', {className: 'muse-pair-code-col'},
                    h('div', {className: 'muse-pair-code-meta'},
                      h('span', {className: 'muse-pair-eyebrow'}, '6 位动态配对码'),
                      h('span', {className: 'muse-section-note'}, expLabel)),
                    h('div', {
                      className: 'muse-pair-pin',
                      'data-muse-mobile-pin': pair.pin,
                    }, pair.pinFormatted || pair.pin),
                    h('div', {className: 'muse-pair-code-actions'},
                      h('button', {
                        type: 'button',
                        className: 'muse-btn-link',
                        'data-muse-mobile-rotate': true,
                        disabled: busy || loading,
                        onClick: () => onRotate?.(),
                      }, '换一个新码'),
                      h('button', {
                        type: 'button',
                        className: 'muse-btn-link',
                        onClick: handleCopyPin,
                      }, copiedPin ? '已复制 6 位码' : '复制 6 位码')),
                    h('div', {className: 'muse-pair-routes'},
                      h('span', {className: 'muse-pair-route-item'},
                        h('span', {className: `muse-status-dot ${pair.bridgeActive ? 'ok' : 'info'}`}),
                        pair.bridgeActive ? '同一 Wi-Fi · 局域网直连已就绪' : '同一 Wi-Fi · 正在准备局域网直连'),
                      h('span', {className: 'muse-pair-route-item'},
                        h('span', {className: `muse-status-dot ${(pair.tunnelReady || pair.tailscaleUrl) ? 'ok' : 'info'}`}),
                        pair.tunnelReady && pair.tailscaleUrl
                          ? '离开 Wi-Fi · Tailscale 直连与加密隧道已就绪'
                          : pair.tailscaleUrl
                            ? '离开 Wi-Fi · Tailscale 私有直连已就绪'
                            : pair.tunnelReady
                              ? '离开 Wi-Fi · 加密隧道已就绪'
                              : '离开 Wi-Fi · 加密隧道准备中（同 Wi-Fi 可先扫码）'))))))
            : h('p', {className: 'muse-pair-loading'}, '暂时没能读取到配对码，请点右侧按钮重试。')),
      h('footer', {className: 'muse-dialog-foot'},
        h('span', {className: 'muse-section-note'}, pair?.paired ? `已有 ${pair.pairedCount || 1} 台手机配对过` : '仅在你确认配对后同步本机状态'),
        h('button', {
          type: 'button',
          className: 'muse-btn-primary',
          onClick: () => onClose?.(),
        }, '完成')));
  }

  function FocusCard({focus, busy, onAction, onSaveDraft, onAsk, className = 'muse-focus-card', isFront = true}) {
    const [editingDraft, setEditingDraft] = React.useState(false);
    const [draftValue, setDraftValue] = React.useState(focus?.draftSlip || '');
    const [copiedDraft, setCopiedDraft] = React.useState(false);

    React.useEffect(() => {
      setEditingDraft(false);
      setDraftValue(focus?.draftSlip || '');
      setCopiedDraft(false);
    }, [focus?.key, focus?.draftSlip]);

    if (!focus) return null;

    const handlePrimary = () => {
      if (focus.primaryAction?.type === 'dispatch_promise') {
        const nextDraft = editingDraft ? draftValue.trim() : (focus.draftSlip || focus.primaryAction.draftText);
        onAction?.({...focus.primaryAction, ...(nextDraft ? {draftText: nextDraft} : {})}, focus);
        return;
      }
      onAction?.(focus.primaryAction, focus);
    };

    return h('article', {
      className,
      ...(isFront ? {'data-muse-focus-card': focus.kind} : {}),
    },
      h('div', {className: 'muse-focus-meta'},
        h('span', {className: 'muse-focus-source'}, focus.sourceLabel),
        focus.timeText ? h('time', null, focus.timeText) : null),
      h('h2', {className: 'muse-focus-title'}, focus.title),
      focus.body ? h('p', {className: 'muse-focus-body'}, cleanPlainMarkdown(focus.body)) : null,
      focus.draftSlip
        ? h('div', {className: 'muse-draft-slip', ...(isFront ? {'data-muse-draft-slip': focus.kind} : {})},
          focus.editableDraft
            ? h('div', {className: 'muse-draft-slip-head'},
              h('span', {className: 'muse-section-note'}, focus.draftKind === 'edited' ? '已按你的修改保存' : '已由 Dot 准备草稿'),
              !editingDraft
                ? h('div', {className: 'muse-hairline-actions'},
                  h('button', {
                    type: 'button',
                    className: 'muse-btn-link',
                    ...(isFront ? {'data-muse-draft-edit': true} : {}),
                    disabled: busy,
                    onClick: () => {
                      setDraftValue(focus.draftSlip || '');
                      setEditingDraft(true);
                    },
                  }, '改两句'),
                  h('button', {
                    type: 'button',
                    className: 'muse-btn-link',
                    'data-muse-draft-copy': true,
                    onClick: () => {
                      try { void globalThis.navigator?.clipboard?.writeText?.(focus.draftSlip || ''); } catch {}
                      setCopiedDraft(true);
                    },
                  }, copiedDraft ? '已复制' : '复制草稿'))
                : null)
            : null,
          editingDraft && focus.editableDraft
            ? h('div', {className: 'muse-draft-editor-wrap'},
              h('textarea', {
                className: 'muse-input muse-draft-textarea',
                'data-muse-draft-editor': true,
                rows: 4,
                value: draftValue,
                disabled: busy,
                onChange: event => setDraftValue(event.target.value),
                onKeyDown: event => {
                  if (event.key === 'Escape') {
                    event.preventDefault?.();
                    event.stopPropagation?.();
                    setDraftValue(focus.draftSlip || '');
                    setEditingDraft(false);
                  }
                },
              }),
              h('div', {className: 'muse-hairline-actions', style: {marginTop: 8}},
                h('button', {
                  type: 'button',
                  className: 'muse-btn-primary',
                  'data-muse-draft-save': true,
                  disabled: busy || !draftValue.trim(),
                  onClick: async () => {
                    await onSaveDraft?.(focus, draftValue.trim());
                    setEditingDraft(false);
                  },
                }, '保存这版草稿'),
                h('button', {
                  type: 'button',
                  className: 'muse-btn-outline',
                  'data-muse-draft-cancel': true,
                  onClick: () => {
                    setDraftValue(focus.draftSlip || '');
                    setEditingDraft(false);
                  },
                }, '取消')))
            : focus.draftSlip)
        : null,
      h('div', {className: 'muse-focus-actions'},
        h('button', {
          type: 'button',
          className: 'muse-btn-primary',
          disabled: busy,
          onClick: handlePrimary,
        }, focus.primaryLabel),
        focus.secondaryLabel
          ? h('button', {
            type: 'button',
            className: 'muse-btn-outline',
            disabled: busy,
            onClick: () => onAction?.(focus.secondaryAction, focus),
          }, focus.secondaryLabel)
          : null,
        focus.laterAction
          ? h('button', {
            type: 'button',
            className: 'muse-btn-link',
            disabled: busy,
            onClick: () => onAction?.(focus.laterAction, focus),
          }, focus.laterLabel || '稍后再看')
          : null,
        focus.handledAction
          ? h('button', {
            type: 'button',
            className: 'muse-btn-link',
            disabled: busy,
            onClick: () => onAction?.(focus.handledAction, focus),
          }, '记为已处理')
          : null,
        focus.askPrompt && focus.primaryAction?.type !== 'ask'
          ? h('button', {
            type: 'button',
            className: 'muse-btn-link',
            disabled: busy,
            onClick: () => onAsk?.(focus.askPrompt),
          }, '问 Dot 一句')
          : null));
  }

  function SessionStatus({session}) {
    return h('span', {className: `muse-session-status is-${session.status}`},
      h('span', {className: `muse-session-dot is-${session.status}`, 'aria-hidden': true}),
      session.statusLabel);
  }

  function PrebakeDismiss({session, busy, onMuseAct}) {
    return h('button', {
      type: 'button',
      className: 'muse-btn-link muse-dismiss',
      'data-muse-prebake-dismiss': session.id,
      'aria-label': `忽略预办：${session.title}`,
      disabled: busy,
      onClick: () => onMuseAct?.({action: 'dossier_act', id: session.id, operation: 'dismiss_prebake'}),
    }, '×');
  }

  function SessionPrimaryAction({session, focus = false, busy, onMuseAct, onApproved, onOpenSession}) {
    const props = {
      type: 'button',
      disabled: busy,
      className: focus ? 'muse-btn-link muse-focus-cta' : 'muse-btn-primary muse-compact-button',
    };
    const adopt = session.status === 'prebake' && h('button', {...props, key: 'adopt',
      [focus ? 'data-muse-focus-adopt' : 'data-muse-session-adopt']: session.id,
      onClick: () => onMuseAct?.({action: 'dossier_act', id: session.id, operation: 'adopt_prebake'}),
    }, '采纳并推进');
    const approve = session.pendingApproval && h('button', {...props, key: 'approve', 'data-muse-session-approve': session.id,
      onClick: async () => {
        const {id, callId} = session.pendingApproval;
        const result = await onMuseAct?.({action: 'session_approve', id: session.id, approvalId: id, callId});
        if (result?.ok) onApproved?.(session);
        else if (result?.fallback === 'open_session') onOpenSession?.(session.id);
      },
    }, '允许一次');
    return [adopt, approve];
  }

  function SessionFocus({session, busy, onOpenSession, onViewDetails, onMuseAct, className = 'muse-focus-card muse-session-focus', isFront = true}) {
    const isPrebake = session.status === 'prebake';
    return h('article', {
      className: `${className}${isPrebake ? ' is-prebake' : ''}`,
      ...(isFront ? {'data-muse-focus-card': 'session'} : {}),
    },
    h('div', {className: 'muse-focus-meta'},
      h(SessionStatus, {session}),
      h('span', null, `工作区 ${session.workspaceTitle}`)),
    h('h2', {className: 'muse-focus-title'}, session.title),
    session.whyHere ? h('p', {className: 'muse-focus-body muse-focus-excerpt'}, cleanPlainMarkdown(session.whyHere)) : null,
    h('div', {className: 'muse-focus-actions'},
      h('button', {
        type: 'button',
        className: 'muse-btn-link muse-session-detail',
        'data-muse-session-open': session.id,
        onClick: () => onViewDetails?.(session.id),
      }, [session.progressLabel, isPrebake ? '查看步骤 ›' : '查看会话 ›'].filter(Boolean).join(' · ')),
      h(SessionPrimaryAction, {session, focus: true, busy, onMuseAct, onOpenSession}),
      isPrebake ? h(PrebakeDismiss, {session, busy, onMuseAct}) : session.pendingApproval ? null : h('button', {
        type: 'button',
        className: 'muse-btn-link muse-focus-cta',
        'data-muse-session-complete': session.id,
        disabled: busy,
        onClick: () => onMuseAct?.({action: 'dossier_act', id: session.id, operation: 'complete'}),
      }, '办妥')));
  }

  function MuseMicroCardFace({item, busy, onOpenMicroCard, onMuseAct, className = 'muse-rail-card', isFront = false}) {
    const stateDot = item.status === 'pending'
      ? h('span', {className: 'muse-session-dot is-wait', 'aria-hidden': true})
      : item.status === 'paused'
        ? h('span', {className: 'muse-session-dot is-stuck', 'aria-hidden': true})
        : h('span', {className: 'muse-micro-ring', 'aria-hidden': true});

    return h('article', {
      className: `${className} muse-micro-card`,
      ...(isFront ? {'data-muse-focus-card': 'microcard'} : {}),
      'data-muse-micro-card': item.id,
    },
    h('div', {className: 'muse-focus-meta'},
      h('span', {className: 'muse-micro-kicker'}, stateDot, item.kicker),
      item.updatedLabel ? h('span', {className: 'muse-micro-updated'}, item.updatedLabel) : null),
    h('h2', {className: 'muse-focus-title'}, item.title),
    item.figures.length
      ? h('dl', {className: 'muse-watch-figures'},
        ...item.figures.map((fig, idx) => h('div', {key: idx, className: 'muse-watch-fig'},
          h('dt', {className: 'muse-watch-fig-label'}, fig.label),
          h('dd', {className: 'muse-watch-fig-value'},
            fig.badgeValue
              ? h('span', {className: 'muse-watch-semver'},
                h('span', {className: 'muse-watch-num'}, fig.mainValue),
                h('span', {className: 'muse-semver-pill', title: `${fig.mainValue}-${fig.badgeValue}`}, fig.badgeValue))
              : h('span', {className: 'muse-watch-num'},
                fig.mainValue,
                fig.unit ? h('span', {className: 'muse-watch-unit'}, ` ${fig.unit}`) : null),
            fig.note ? h('span', {className: 'muse-watch-note'}, fig.note) : null))))
      : (item.sourceSummary ? h('p', {className: 'muse-focus-body muse-focus-excerpt'}, item.sourceSummary) : null),
    h('div', {className: 'muse-focus-actions'},
      h('button', {
        type: 'button',
        className: 'muse-btn-link muse-session-detail',
        'data-muse-micro-open': item.id,
        onClick: () => onOpenMicroCard?.(item.id),
      }, '查看明细 ›'),
      h('button', {
        type: 'button',
        className: 'muse-btn-link muse-micro-refresh',
        'data-muse-micro-refresh': item.id,
        disabled: busy,
        onClick: () => onMuseAct?.({action: 'micro_card_act', id: item.id, operation: 'refresh'}),
      }, '↻ 刷新')));
  }

  function MuseMicroCardDialog({card, busy, onClose, onMuseAct, onAsk}) {
    const dialog = React.useRef(null);
    React.useEffect(() => {
      const el = dialog.current;
      if (!el || el.open) return;
      if (typeof el.showModal === 'function') el.showModal();
      else el.setAttribute('open', '');
    });
    const sections = Array.isArray(card.sections) ? card.sections : [];
    const blocks = Array.isArray(card.blocks) ? card.blocks : [];
    return h('dialog', {
      ref: dialog,
      className: 'muse-dialog muse-micro-dialog',
      'aria-labelledby': 'muse-micro-dialog-title',
      'data-muse-micro-detail': card.id,
      onCancel: event => { event.preventDefault(); onClose?.(); },
    },
    h('header', {className: 'muse-dialog-head'},
      h('div', null,
        h('p', {className: 'muse-sheet-sub'}, [card.kicker, card.updatedLabel, card.cadenceLabel].filter(Boolean).join(' · ')),
        h('h2', {className: 'muse-dialog-title', id: 'muse-micro-dialog-title'}, card.title)),
      h('button', {type: 'button', className: 'muse-btn-outline', onClick: onClose}, '关闭')),
    h('div', {className: 'muse-dialog-body muse-micro-dialog-body'},
      sections.length ? sections.map((sec, idx) => h('section', {key: idx, className: 'muse-micro-section'},
        sec.title ? h('h3', {className: 'muse-micro-section-title'}, sec.title) : null,
        sec.note ? h('p', {className: 'muse-hairline-sub'}, sec.note) : null,
        sec.kind === 'metric_trend' && Array.isArray(sec.figures)
          ? h('dl', {className: 'muse-watch-figures muse-watch-figures-detail'},
            ...sec.figures.map((fig, fi) => h('div', {key: fi, className: 'muse-watch-fig'},
              h('dt', {className: 'muse-watch-fig-label'}, fig.label),
              h('dd', {className: 'muse-watch-fig-value'},
                h('span', {className: 'muse-watch-num'}, fig.value, fig.unit ? h('span', {className: 'muse-watch-unit'}, ` ${fig.unit}`) : null),
                fig.note ? h('span', {className: 'muse-watch-note'}, fig.note) : null))))
          : null,
        sec.kind === 'notes' && Array.isArray(sec.paragraphs)
          ? sec.paragraphs.map((p, pi) => h('p', {key: pi, className: 'muse-micro-para'}, p))
          : null,
        sec.kind === 'source_links' && Array.isArray(sec.entries)
          ? sec.entries.map((entry, ei) => h('div', {key: ei, className: 'muse-hairline-row'},
            h('div', {className: 'muse-hairline-main'},
              entry.kicker ? h('div', {className: 'muse-hairline-sub'}, entry.kicker) : null,
              h('div', {className: 'muse-hairline-title'}, entry.title),
              entry.caption ? h('div', {className: 'muse-hairline-sub'}, entry.caption) : null),
            entry.url ? h('a', {className: 'muse-btn-link', href: entry.url, target: '_blank', rel: 'noopener noreferrer'}, '查看 ›') : null))
          : null,
        sec.kind === 'table' && Array.isArray(sec.columns)
          ? h('div', {className: 'muse-micro-table'},
            h('div', {className: 'muse-micro-table-head'},
              ...sec.columns.slice(0, 4).map((col, ci) => h('span', {key: ci}, col))),
            ...(sec.tableRows || []).map((row, ri) => h('div', {key: ri, className: 'muse-micro-table-row'},
              ...sec.columns.slice(0, 4).map((_, ci) => h('span', {key: ci}, row[ci] ?? '')))))
          : null,
        sec.kind === 'rank_lists' && Array.isArray(sec.lists)
          ? sec.lists.map((list, li) => h('div', {key: li, className: 'muse-micro-rank-list'},
            list.title ? h('h4', {className: 'muse-hairline-sub'}, list.title) : null,
            ...(list.items || []).map((item, ii) => h('div', {key: ii, className: 'muse-hairline-row'},
              h('div', {className: 'muse-hairline-main'},
                h('div', {className: 'muse-hairline-title'}, `${item.rank}. ${item.name}`),
                item.summary ? h('div', {className: 'muse-hairline-sub'}, item.summary) : null),
              h('span', {className: 'muse-section-note'}, item.value)))))
          : null,
        sec.footnote ? h('p', {className: 'muse-hairline-sub'}, sec.footnote) : null))
        : blocks.map((blk, bi) => h('div', {key: bi, className: 'muse-micro-section'},
          h('h3', {className: 'muse-micro-section-title'}, blk.label),
          blk.type === 'metric_strip' && Array.isArray(blk.items)
            ? h('dl', {className: 'muse-watch-figures muse-watch-figures-detail'},
              ...blk.items.map((it, ii) => h('div', {key: ii, className: 'muse-watch-fig'},
                h('dt', {className: 'muse-watch-fig-label'}, it.label),
                h('dd', {className: 'muse-watch-fig-value'}, h('span', {className: 'muse-watch-num'}, it.value),
                  it.delta ? h('span', {className: 'muse-watch-note'}, it.delta) : null))))
            : null,
          blk.type === 'status_list' && Array.isArray(blk.rows)
            ? blk.rows.map((r, ri) => h('div', {key: ri, className: 'muse-hairline-row'},
              h('span', {className: 'muse-hairline-title'}, r.name),
              h('span', {className: 'muse-section-note'}, r.value)))
            : null))),
    h('footer', {className: 'muse-dialog-foot'},
      h('button', {
        type: 'button',
        className: 'muse-btn-link',
        onClick: () => {
          onClose?.();
          onAsk?.(`围绕「${card.title}」，帮我解释一下最新数据变化。`);
        },
      }, '在对话中聊这张卡'),
      h('button', {
        type: 'button',
        className: 'muse-btn-primary',
        disabled: busy,
        'data-muse-micro-dialog-refresh': card.id,
        onClick: () => onMuseAct?.({action: 'micro_card_act', id: card.id, operation: 'refresh'}),
      }, busy ? '刷新中…' : '立即刷新')));
  }

  function MuseFocusCarousel({
    cards,
    busy,
    onAction,
    onSaveDraft,
    onAsk,
    onOpenSession,
    onViewDetails,
    onOpenMicroCard,
    onMuseAct,
  }) {
    const count = cards.length;
    const wrapIdx = i => ((i % count) + count) % count;
    const [activeIdx, setActiveIdx] = React.useState(0);
    const [baseSlot, setBaseSlot] = React.useState(0);
    const [viewWidth, setViewWidth] = React.useState(880);
    const railRef = React.useRef(null);
    const slotRefs = React.useRef(new Map());
    const stateRef = React.useRef({
      pos: 0, target: 0, frame: 0, drag: null, blockClick: false, wheelTimer: 0, count,
    });

    const isLoop = count > 1;
    const peek = viewWidth < 560 ? 14 : 16;
    const gap = 14;
    const visibleFull = viewWidth >= 820 ? Math.min(count, 3) : viewWidth >= 560 ? Math.min(count, 2) : 1;
    const leftOffset = peek + gap;
    const cardWidth = isLoop
      ? Math.max(228, Math.min(340, Math.floor((viewWidth - leftOffset * 2 - (visibleFull - 1) * gap) / visibleFull)))
      : Math.min(360, viewWidth);
    const pitch = cardWidth + gap;

    const layoutNow = (pos, curW = viewWidth) => {
      const s = stateRef.current;
      s.pos = pos;
      const wPeek = curW < 560 ? 14 : 16;
      const wVisible = curW >= 820 ? Math.min(count, 3) : curW >= 560 ? Math.min(count, 2) : 1;
      const wLeft = wPeek + gap;
      const wCard = isLoop
        ? Math.max(228, Math.min(340, Math.floor((curW - wLeft * 2 - (wVisible - 1) * gap) / wVisible)))
        : Math.min(360, curW);
      const wPitch = wCard + gap;
      const nextBase = Math.floor(pos);
      setBaseSlot(prev => (prev === nextBase ? prev : nextBase));
      const nextActive = wrapIdx(Math.round(pos));
      setActiveIdx(prev => (prev === nextActive ? prev : nextActive));
      for (const [k, el] of slotRefs.current.entries()) {
        if (!el) continue;
        const x = wLeft + (k - pos) * wPitch;
        const isPeek = x < wLeft - 6 || x + wCard > curW - wLeft + 6;
        el.style.width = `${wCard}px`;
        el.style.transform = `translate3d(${x.toFixed(2)}px,0,0)`;
        el.classList.toggle('is-peek', isPeek);
        el.setAttribute('aria-hidden', isPeek ? 'true' : 'false');
      }
    };

    const goTo = nextTarget => {
      if (!isLoop) return;
      const s = stateRef.current;
      if (s.frame) cancelAnimationFrame(s.frame);
      s.target = Math.round(nextTarget);
      const wrapped = wrapIdx(s.target);
      setActiveIdx(wrapped);
      const railEl = railRef.current;
      if (!railEl || typeof requestAnimationFrame !== 'function' || Math.abs(s.target - s.pos) < 0.002) {
        s.pos = s.target = wrapped;
        setBaseSlot(wrapped);
        layoutNow(wrapped);
        return;
      }
      const start = s.pos;
      const delta = s.target - start;
      const duration = Math.min(340, 200 + 50 * Math.abs(delta));
      const began = performance.now();
      const tick = now => {
        if (!railRef.current) { s.frame = 0; return; }
        const t = Math.min(1, (now - began) / duration);
        if (t < 1) {
          const eased = 1 - Math.pow(1 - t, 3.15);
          layoutNow(start + delta * eased, railRef.current.clientWidth || viewWidth);
          s.frame = requestAnimationFrame(tick);
        } else {
          s.frame = 0;
          s.pos = s.target = wrapped;
          setBaseSlot(wrapped);
          layoutNow(wrapped, railRef.current.clientWidth || viewWidth);
        }
      };
      s.frame = requestAnimationFrame(tick);
    };

    React.useEffect(() => {
      stateRef.current.count = count;
      if (activeIdx >= count) {
        stateRef.current.pos = stateRef.current.target = 0;
        setActiveIdx(0);
        setBaseSlot(0);
      }
      const railEl = railRef.current;
      if (!railEl || !isLoop) return;
      const measure = () => {
        const nextW = railEl.clientWidth || 880;
        setViewWidth(nextW);
        layoutNow(stateRef.current.pos, nextW);
      };
      measure();
      const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
      ro?.observe(railEl);
      const onWheel = e => {
        if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || Math.abs(e.deltaX) < 0.5) return;
        e.preventDefault();
        const s = stateRef.current;
        if (s.frame) { cancelAnimationFrame(s.frame); s.frame = 0; }
        clearTimeout(s.wheelTimer);
        const wNow = railEl.clientWidth || viewWidth;
        const wVis = wNow >= 820 ? 3 : wNow >= 560 ? 2 : 1;
        const wLeft = (wNow < 560 ? 14 : 16) + gap;
        const pNow = Math.max(228, Math.min(340, Math.floor((wNow - wLeft * 2 - (wVis - 1) * gap) / wVis))) + gap;
        layoutNow(s.pos + e.deltaX / pNow, wNow);
        s.wheelTimer = setTimeout(() => goTo(Math.round(stateRef.current.pos)), 110);
      };
      railEl.addEventListener('wheel', onWheel, {passive: false});
      return () => {
        ro?.disconnect();
        railEl.removeEventListener('wheel', onWheel);
        if (stateRef.current.frame) cancelAnimationFrame(stateRef.current.frame);
        clearTimeout(stateRef.current.wheelTimer);
      };
    }, [count, isLoop]);

    React.useEffect(() => {
      if (railRef.current && isLoop) {
        layoutNow(stateRef.current.pos, railRef.current.clientWidth || viewWidth);
      }
    }, [baseSlot, viewWidth, isLoop]);

    const renderCard = (card, isFront) => {
      const cardClass = isFront ? 'muse-card-unit muse-focus-card' : 'muse-card-unit muse-rail-card';
      if (card.kind === 'microcard') {
        return h(MuseMicroCardFace, {
          item: card,
          busy,
          onOpenMicroCard,
          onMuseAct,
          className: cardClass,
          isFront,
        });
      }
      if (card.session) {
        return h(SessionFocus, {
          session: card.session,
          busy,
          onOpenSession,
          onViewDetails,
          onMuseAct,
          className: `${cardClass} muse-session-focus`,
          isFront,
        });
      }
      if (card.draftSlip || card.editableDraft) {
        return h(FocusCard, {focus: card, busy, onAction, onSaveDraft, onAsk, className: cardClass, isFront});
      }
      return h('article', {
        className: cardClass,
        ...(isFront ? {'data-muse-focus-card': card.kind} : {}),
      },
      h('div', {className: 'muse-focus-meta'},
        h('span', {className: 'muse-focus-source'}, card.sourceLabel),
        card.timeText ? h('time', null, card.timeText) : null),
      h('h2', {className: 'muse-focus-title'}, card.title),
      card.body ? h('p', {className: 'muse-focus-body muse-focus-excerpt'}, cleanPlainMarkdown(card.body)) : null,
      h('div', {className: 'muse-focus-actions'},
        h('button', {
          type: 'button',
          className: 'muse-btn-link muse-focus-cta',
          disabled: busy,
          onClick: () => card.primaryAction?.type === 'ask'
            ? onAsk?.(card.primaryAction.prompt)
            : onAction?.(card.primaryAction, card),
        }, card.primaryLabel || '去处理 ›'),
        card.secondaryLabel ? h('button', {
          type: 'button',
          className: 'muse-btn-link',
          disabled: busy,
          onClick: () => card.secondaryAction?.type === 'ask'
            ? onAsk?.(card.secondaryAction.prompt)
            : onAction?.(card.secondaryAction, card),
        }, card.secondaryLabel) : null));
    };

    const virtualIndices = isLoop
      ? Array.from({length: visibleFull + 3}, (_, offset) => baseSlot - 1 + offset)
      : [0];
    const safeActive = wrapIdx(activeIdx);

    return h('section', {
      className: 'muse-focus-deck',
      'aria-label': '今日焦点事项',
      'data-muse-focus-deck': true,
      onKeyDown: isLoop ? e => {
        if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.target?.closest?.('input,textarea')) {
          e.preventDefault();
          goTo(stateRef.current.target + (e.key === 'ArrowLeft' ? -1 : 1));
        }
      } : undefined,
    },
      h('div', {className: 'muse-focus-deck-head'},
        h('div', {className: 'muse-focus-deck-meta'},
          h('span', {className: 'muse-section-title'}, '焦点事项'),
          h('span', {className: 'muse-section-note'}, `${count} 项`))),
      h('div', {className: `muse-rail-wrap${isLoop ? ' is-loop has-left has-right' : ''}`},
        h('div', {
          ref: railRef,
          className: `muse-card-rail${isLoop ? ' is-loop' : ''}`,
          role: 'region',
          'aria-roledescription': isLoop ? '轮播' : undefined,
          onPointerDown: e => {
            if (!isLoop || e.button !== 0 || e.target?.closest?.('button,a,input')) return;
            const s = stateRef.current;
            if (s.frame) { cancelAnimationFrame(s.frame); s.frame = 0; }
            s.drag = {id: e.pointerId, startX: e.clientX, startPos: s.pos, lastX: e.clientX, lastT: performance.now(), vx: 0, moved: false};
          },
          onPointerMove: e => {
            const s = stateRef.current;
            if (!s.drag || e.pointerId !== s.drag.id) return;
            const dx = e.clientX - s.drag.startX;
            if (!s.drag.moved && Math.abs(dx) > 6) {
              s.drag.moved = true;
              railRef.current?.classList.add('is-dragging');
              railRef.current?.setPointerCapture?.(s.drag.id);
            }
            if (s.drag.moved) {
              const now = performance.now();
              const dt = Math.max(8, now - s.drag.lastT);
              s.drag.vx = (e.clientX - s.drag.lastX) / dt;
              s.drag.lastX = e.clientX;
              s.drag.lastT = now;
              layoutNow(s.drag.startPos - dx / pitch);
            }
          },
          onPointerUp: e => {
            const s = stateRef.current;
            if (!s.drag || e.pointerId !== s.drag.id) return;
            const d = s.drag;
            s.drag = null;
            railRef.current?.classList.remove('is-dragging');
            if (d.moved) {
              s.blockClick = true;
              setTimeout(() => { stateRef.current.blockClick = false; }, 60);
              goTo(Math.round(s.pos - (d.vx * 140) / pitch));
            }
          },
        },
        ...virtualIndices.map(k => {
          const idx = wrapIdx(k);
          const card = cards[idx];
          const isFront = k === baseSlot || (!isLoop && idx === safeActive);
          const x = leftOffset + (k - stateRef.current.pos) * pitch;
          const isPeek = isLoop && (x < leftOffset - 6 || x + cardWidth > viewWidth - leftOffset + 6);
          return h('div', {
            key: `slot-${k}-${card.key}`,
            ref: el => {
              if (el) slotRefs.current.set(k, el);
              else slotRefs.current.delete(k);
            },
            className: `muse-card-slot${isPeek ? ' is-peek' : ''}`,
            'data-muse-slot': k,
            'data-muse-logical-idx': idx,
            style: isLoop ? {width: `${cardWidth}px`, transform: `translate3d(${x.toFixed(2)}px,0,0)`} : undefined,
            onClick: e => {
              if (stateRef.current.blockClick) {
                e.preventDefault();
                e.stopPropagation();
                return;
              }
              if (isPeek) {
                e.preventDefault();
                e.stopPropagation();
                goTo(stateRef.current.target + (k < stateRef.current.pos ? -1 : 1));
              }
            },
          }, renderCard(card, isFront));
        }))),
      isLoop ? h('div', {className: 'muse-rail-pager', role: 'group', 'aria-label': '焦点卡片页码'},
        ...cards.map((c, idx) => h('button', {
          key: c.key,
          type: 'button',
          className: idx === safeActive ? 'active' : '',
          'aria-label': `第 ${idx + 1} 张，${c.title}`,
          'aria-current': idx === safeActive ? 'true' : 'false',
          onClick: () => {
            let diff = idx - safeActive;
            if (diff > count / 2) diff -= count;
            if (diff < -count / 2) diff += count;
            if (diff !== 0) goTo(stateRef.current.target + diff);
          },
        }))) : null);
  }

  function PrebakeDetail({session, busy, onClose, onMuseAct, onOpenSession}) {
    const dialog = React.useRef(null);
    React.useEffect(() => {
      if (typeof dialog.current?.showModal === 'function') dialog.current.showModal();
      else dialog.current?.setAttribute('open', '');
    }, []);
    const trigger = session.prebakeTrigger;
    const cost = Number.isFinite(trigger?.tokenCost) ? `${trigger.tokenCost.toLocaleString('zh-CN')} Token` : '';
    const metadata = [trigger?.source, trigger?.workspace && `工作区 ${trigger.workspace}`, cost].filter(Boolean);
    return h('dialog', {
      ref: dialog,
      className: 'muse-dialog muse-prebake-detail',
      'aria-labelledby': 'muse-prebake-title',
      'data-muse-prebake-detail': session.id,
      onCancel: event => { event.preventDefault(); onClose(); },
    },
    h('header', {className: 'muse-dialog-head'},
      h('div', null,
        h(SessionStatus, {session}),
        h('h2', {className: 'muse-dialog-title', id: 'muse-prebake-title'}, session.title),
        metadata.length ? h('p', {className: 'muse-sheet-sub muse-prebake-trigger'}, `触发于 ${metadata.join(' · ')}`) : null),
      h('button', {type: 'button', className: 'muse-btn-outline', onClick: onClose}, '关闭')),
    h('div', {className: 'muse-dialog-body'},
      session.whyHere ? h('p', null, cleanPlainMarkdown(session.whyHere)) : null,
      session.checklist.length ? h('ul', {className: 'muse-prebake-checklist'},
        ...session.checklist.map((step, index) => h('li', {key: step.id ?? index},
          `${step.checked ? '✓ ' : '○ '}${step.text || step.title || step.label || ''}`))) : null,
      session.artifactMarkdown ? h('pre', {className: 'muse-prebake-draft'}, session.artifactMarkdown) : null),
    h('footer', {className: 'muse-dialog-foot'},
      h('button', {
        type: 'button', className: 'muse-btn-link', disabled: busy,
        onClick: async () => {
          const result = await onMuseAct?.({action: 'dossier_act', id: session.id, operation: 'dismiss_prebake'});
          if (result?.ok) onClose();
        },
      }, '忽略预办'),
      h('button', {
        type: 'button', className: 'muse-btn-primary', disabled: busy,
        'data-muse-prebake-adopt': session.id,
        onClick: async () => {
          const result = await onMuseAct?.({action: 'dossier_act', id: session.id, operation: 'adopt_prebake'});
          if (result?.ok) {
            onClose();
            onOpenSession?.(session.id);
          }
        },
      }, '继续对话 ›')));
  }

  const timelineIcons = {
    work: 'M2 4h4l1.5 1.5H12v6H2z',
    admin: 'M3.5 2h7v10l-1.8-1-1.7 1-1.8-1-1.7 1zM5.5 5h3M5.5 7.4h3',
    life: 'M2.7 5h8.6l.8 7H1.9zM4.8 5V4a2.2 2.2 0 0 1 4.4 0v1',
    birthday: 'M2 11.7h10V7.5H2zM7 7.5V5.3M7 3.8c-1.7 0-.8-1.8 0-2.3.8.5 1.7 2.3 0 2.3ZM2 9.3h10',
    note: 'M4 2.4h6v9.3L7 9.5l-3 2.2z',
  };

  function Stage4TimelineRow({row, onOpenSession, onAsk, onMuseAct, busy, showsTime = true}) {
    const [expanded, setExpanded] = React.useState(false);
    const icon = timelineIcons[row.iconCategory] || timelineIcons[row.kind === 'reminder' ? 'note' : 'work'];
    const group = row.groupedNames?.length > 1;
    const detail = group ? row.groupedNames.join('、') : row.subtitle || row.location || row.sourceLabel;
    const action = row.actionLabel && row.actionPrompt && !(row.kind === 'reminder' && row.iconCategory === 'life');
    return h('div', {className: `muse-day-entry${showsTime ? '' : ' is-untimed'}`, 'data-muse-timeline-row': row.id},
      h('div', {className: `muse-day-grid${showsTime ? '' : ' is-untimed'}`},
        showsTime ? h('span', {className: `muse-day-time${row.overdue ? ' is-overdue' : ''}`},
          row.overdue ? h('span', {className: 'muse-dot-overdue', 'aria-hidden': true}) : null,
          row.timeLabel) : null,
        h('svg', {viewBox: '0 0 14 14', width: 14, height: 14, 'aria-hidden': true,
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.45, strokeLinejoin: 'round', strokeLinecap: 'round'},
        h('path', {d: icon})),
        h('div', {className: 'muse-day-title'}, row.title),
        h('div', {className: 'muse-day-action'}, action ? h('button', {
          type: 'button', className: 'muse-btn-link', disabled: busy, 'data-muse-timeline-action': row.id,
          onClick: () => onAsk?.(row.actionPrompt),
        }, h('span', {className: 'muse-session-dot is-ai-inline', 'aria-hidden': true}), row.actionLabel) : null),
        row.kind === 'reminder'
          ? h('button', {
            type: 'button',
            className: 'muse-day-terminal',
            'data-muse-reminder-toggle': row.id,
            disabled: busy,
            'aria-label': `勾销提醒：${row.title}`,
            onClick: () => onMuseAct?.({action: 'reminder_act', id: row.id, text: row.title, operation: 'toggle'}),
          }, h('span', {className: 'muse-day-ring'}))
          : row.linkedDossierId || detail ? h('button', {
            type: 'button', className: 'muse-btn-link muse-day-terminal',
            'aria-label': `${group ? '展开生日名单' : '查看日程'}：${row.title}`,
            'aria-expanded': row.linkedDossierId ? undefined : expanded,
            onClick: () => row.linkedDossierId ? onOpenSession?.(row.linkedDossierId) : setExpanded(!expanded),
          }, group ? (expanded ? '▾' : '▸') : '›') : h('span', {className: 'muse-day-terminal'})),
      expanded && detail ? h('p', {className: 'muse-hairline-sub muse-day-expanded'}, detail) : null);
  }

  function MuseDayZeroWorkspaceCard({onboarding}) {
    const items = Array.isArray(onboarding?.items) ? onboarding.items : [];
    const selectedIds = Array.isArray(onboarding?.selectedIds) ? onboarding.selectedIds : [];
    const query = onboarding?.query || '';
    const expanded = onboarding?.expanded === true;
    const isFixture = row => /fixtures?/i.test(String(row?.disambiguator || '') + ' ' + String(row?.label || ''));
    const ordered = [...items]
      .filter(row => query.trim() || !isFixture(row))
      .sort((a, b) => (Number(b.sessionCount || 0) - Number(a.sessionCount || 0)));
    const listSource = ordered.length ? ordered : items;
    const visible = expanded || query.trim() ? listSource : listSource.slice(0, 6);
    const remainingCount = Math.max(0, listSource.length - visible.length);

    return h('section', {className: 'muse-day0-card', 'data-muse-day0-workspaces': true, 'aria-label': '选择关注工作区'},
      h('div', {className: 'muse-day0-head'},
        h('div', null,
          h('span', {className: 'muse-day0-step-tag'}, '步骤 1 / 2 · 本地工作区'),
          h('h2', {className: 'muse-day0-title'}, '选几个你想让 Dot 盯住的工作区'),
          h('p', {className: 'muse-day0-sub'}, '仅只读授权目录内的进度与说明；勾选后立即消化出初见简报，未勾选的目录绝不触碰。'))),
      h('div', {className: 'muse-day0-toolbar'},
        h('input', {
          type: 'search',
          className: 'muse-input',
          'aria-label': '搜索工作区',
          placeholder: '搜索工作区名称…',
          value: query,
          disabled: onboarding?.saving,
          onChange: event => onboarding?.onQueryChange?.(event.target.value),
          onKeyDown: event => {
            if (event.key === 'Enter') {
              event.preventDefault();
              onboarding?.onSearch?.(query);
            }
          },
        }),
        onboarding?.canPick
          ? h('button', {
            ref: onboarding.pickerBtnRef,
            type: 'button',
            className: 'muse-btn-outline',
            'data-muse-day0-add-folder': true,
            disabled: onboarding?.saving,
            onClick: () => onboarding?.onTogglePicker?.(),
          }, '+ 添加本地文件夹…')
          : null,
        items.length > 0
          ? h('button', {
            type: 'button',
            className: 'muse-btn-link',
            disabled: onboarding?.saving,
            onClick: () => onboarding?.onSelectAll?.(),
          }, selectedIds.length >= listSource.length && listSource.length > 0 ? '清空已选' : '全选')
          : null),
      onboarding?.canPick ? onboarding?.renderFolderPicker?.() : null,
      onboarding?.error ? h('p', {className: 'muse-notice-line', role: 'alert'}, onboarding.error) : null,
      onboarding?.loading && items.length === 0
        ? h('p', {className: 'muse-rail-empty', role: 'status'}, '正在读取本机已登记的工作区…')
        : visible.length > 0
          ? h('div', {className: 'muse-day0-list'},
            ...visible.map(row => h('label', {key: row.id, className: 'muse-day0-row', 'data-muse-day0-row': row.id},
              h('input', {
                type: 'checkbox',
                checked: selectedIds.includes(row.id),
                disabled: onboarding?.saving,
                onChange: () => onboarding?.onToggle?.(row.id),
              }),
              h('span', {className: 'muse-day0-row-main'},
                h('span', {className: 'muse-day0-row-name'}, row.label),
                row.disambiguator
                  ? h('span', {className: 'muse-day0-row-meta'}, ` · ${row.disambiguator}`)
                  : null),
              h('span', {className: 'muse-day0-row-meta'}, `${row.sessionCount ?? 0} 个会话`))))
          : h('p', {className: 'muse-rail-empty'},
            query.trim() ? '没有匹配的工作区，换个关键词或点「添加本地文件夹…」。' : '还没有发现已登记的工作区，可点上方「添加本地文件夹…」或先跳过直接连手机。'),
      remainingCount > 0
        ? h('button', {
          type: 'button',
          className: 'muse-btn-link',
          style: {marginTop: 6},
          onClick: () => onboarding?.onExpandAll?.(),
        }, `展开全部 ${listSource.length} 个工作区 ▾`)
        : null,
      h('div', {className: 'muse-day0-foot'},
        h('button', {
          type: 'button',
          className: 'muse-btn-primary',
          'data-muse-day0-confirm': true,
          disabled: onboarding?.saving || selectedIds.length === 0,
          onClick: () => onboarding?.onConfirm?.(),
        }, onboarding?.saving ? '正在消化工作区…' : `确认授权并立即消化（${selectedIds.length}）→`),
        h('button', {
          type: 'button',
          className: 'muse-btn-link',
          'data-muse-day0-skip': true,
          disabled: onboarding?.saving,
          onClick: () => onboarding?.onSkip?.(),
        }, '先跳过，直接连手机')));
  }

  function MuseTodayView({
    model,
    busy,
    onAction,
    onSaveDraft,
    onPinFocus,
    onAsk,
    onCarryPrompt,
    onOpenProject,
    onOpenSession,
    onViewDetails = onOpenSession,
    onOpenMicroCard,
    onOpenWorkspacePicker,
    onOpenTab,
    onMuseAct,
    onOpenMobilePair,
    workspaceOnboarding = null,
    mobileHeroDismissed = false,
    onDismissMobileHero,
    contextHintDismissed = false,
    onDismissContextHint,
  }) {
    const [addingReminder, setAddingReminder] = React.useState(false);
    const [reminderDraft, setReminderDraft] = React.useState('');
    const eventCount = model.stage4Timeline?.filter(row => row.kind === 'event').length ?? model.events.length;
    const showDay0 = Boolean(workspaceOnboarding?.needed && !workspaceOnboarding?.skipped);
    const showMobileHero = Boolean(model.mobile && !model.mobile.paired && !mobileHeroDismissed);
    const hasAuthorizedWorkspaces = model.mountedWorkspaces.length > 0 || model.today.dots.length > 0;
    const showContextHint = Boolean(!showDay0 && !contextHintDismissed && hasAuthorizedWorkspaces);

    const agendaCount = model.stage4Timeline ? model.stage4Timeline.length : (model.events.length + model.today.promises.length);
    const focusDeck = Array.isArray(model.focusDeck) ? model.focusDeck : [];
    const totalFocusCount = Math.max(focusDeck.length, model.carouselCards.length);
    const timedAgenda = model.stage4Agenda ? model.stage4Agenda.timed : (model.stage4Timeline ?? []);
    const untimedAgenda = model.stage4Agenda ? model.stage4Agenda.untimed : [];
    const headlineTitle = (model.prebakeCount > 0 || model.today.urgent.length > 0)
      ? `${model.greetingPrefix}，先定这一件事。`
      : model.greeting;

    const submitReminder = async event => {
      event?.preventDefault?.();
      const text = reminderDraft.trim();
      if (!text || busy) return;
      const res = await onMuseAct?.({action: 'reminder_act', operation: 'add', text, timeLabel: '随时'});
      if (res?.ok !== false) {
        setReminderDraft('');
        setAddingReminder(false);
      }
    };

    return h('div', {className: 'muse-stage'},
      h('section', {className: 'muse-hero'},
        h('p', {className: 'muse-kicker'}, model.dateText),
        h('h1', {className: 'muse-greeting'}, headlineTitle),
        h('p', {className: 'muse-subline'},
          model.prebakeCount
            ? [h('span', {key: 'dot', className: 'muse-session-dot is-prebake', 'aria-hidden': true}),
              ` ${model.prebakeCount} 项预办 · ${agendaCount} 件今日事项`]
            : (totalFocusCount > 0 || agendaCount > 0)
              ? `${totalFocusCount} 项焦点 · ${agendaCount} 件今日事项`
              : model.heroSubline)),
      model.paused
        ? h('div', {className: 'muse-notice-line', role: 'status'},
          h('span', null, '项目主动协调目前已暂停；你可以继续自己点开对话或恢复提醒。'),
          h('button', {type: 'button', className: 'muse-btn-link', onClick: () => onOpenTab?.('connections')}, '去连接页查看'))
        : null,
      model.digest.isQuietToday
        ? h('div', {className: 'muse-notice-line info', role: 'status'},
          h('span', null, '今天已设为「先别敲我」，主动提醒保持安静。'),
          h('button', {type: 'button', className: 'muse-btn-link', onClick: () => onOpenTab?.('connections')}, '调整节律'))
        : null,
      model.authProblems?.length > 0
        ? h('div', {className: 'muse-notice-line', role: 'status', 'data-muse-source-auth-banner': true},
          h('span', null, `部分连接授权已失效，需要重新授权：${model.authProblems.map(row => row.name).join('、')}。`),
          h('button', {type: 'button', className: 'muse-btn-link', onClick: () => onOpenTab?.('connections')}, '去重新授权'))
        : null,
      model.unavailableProblems?.length > 0
        ? h('div', {className: 'muse-notice-line info', role: 'status', 'data-muse-source-unavailable-banner': true},
          h('span', null, `上次读取${model.unavailableProblems.map(row => row.name).join('、')}暂时失败（已保留上次读到的记录，授权仍有效）。`),
          h('div', {className: 'muse-hairline-actions'},
            h('button', {
              type: 'button',
              className: 'muse-btn-link',
              'data-muse-sources-refresh': true,
              disabled: busy,
              onClick: () => onMuseAct?.({action: 'sources_refresh'}),
            }, '立即重试'),
            h('button', {type: 'button', className: 'muse-btn-link', onClick: () => onOpenTab?.('connections')}, '去连接页查看')))
        : null,
      h('div', {className: 'muse-grid'},
        h('div', {className: 'muse-col-main'},
          showDay0 ? h(MuseDayZeroWorkspaceCard, {onboarding: workspaceOnboarding}) : null,
          showMobileHero
            ? h('section', {className: 'muse-mobile-hero', 'data-muse-mobile-hero': true, 'aria-label': '把 Dot 装进手机'},
              h('div', {className: 'muse-mobile-hero-copy'},
                h('div', {className: 'muse-mobile-hero-kicker'},
                  h('span', null, showDay0 ? '步骤 2 / 2 · 随身端' : '把 Dot 装进手机')),
                h('h2', {className: 'muse-mobile-hero-title'}, '出门在外，手机也能随时盯住桌面进度'),
                h('p', {className: 'muse-mobile-hero-sub'}, '支持 iOS App Store 与 Android 直装 APK · 同一 Wi-Fi 直连与离开 Wi-Fi 加密隧道自动切换，无需注册账号。')),
              h('div', {className: 'muse-mobile-hero-actions'},
                h('button', {
                  type: 'button',
                  className: 'muse-btn-primary',
                  'data-muse-hero-pair-btn': true,
                  onClick: () => onOpenMobilePair?.(true),
                }, '扫码下载并连接手机'),
                onDismissMobileHero
                  ? h('button', {
                    type: 'button',
                    className: 'muse-btn-link',
                    'data-muse-hero-dismiss': true,
                    onClick: () => onDismissMobileHero(),
                  }, '暂不连接')
                  : null))
            : null,
          focusDeck.length > 0
            ? h(MuseFocusCarousel, {
              cards: focusDeck,
              busy,
              onAction,
              onSaveDraft,
              onAsk,
              onOpenSession,
              onViewDetails,
              onOpenMicroCard,
              onMuseAct,
            })
            : (model.focus?.session
              ? h(SessionFocus, {session: model.focus.session, busy, onOpenSession, onViewDetails, onMuseAct})
              : h(FocusCard, {focus: model.focus, busy, onAction, onSaveDraft, onAsk})),
          showContextHint
            ? h('div', {className: 'muse-context-hint', 'data-muse-context-hint': true},
              h('span', null, '想让 Dot 顺手盯着日程、邮件或笔记？以后随时去「连接」页按需授权 Google 三件套 / flomo / 滴答清单 / 微信。'),
              h('div', {className: 'muse-hairline-actions'},
                h('button', {type: 'button', className: 'muse-btn-link', onClick: () => onOpenTab?.('connections')}, '去连接页看看 →'),
                onDismissContextHint
                  ? h('button', {type: 'button', className: 'muse-btn-link muse-dismiss', 'aria-label': '收起提示', onClick: () => onDismissContextHint()}, '×')
                  : null))
            : null,
          model.proactiveSettings && model.carouselCards.length > 5
            ? h('button', {type: 'button', className: 'muse-btn-link', onClick: () => onOpenTab?.('threads')},
              `全部 ${model.carouselCards.length} 件 ›`) : null),
        h('aside', {className: 'muse-col-rail', 'aria-label': '日程与随手办'},
          model.stage4Timeline ? h('div', {className: 'muse-rail-group'},
            h('h3', {className: 'muse-rail-title'},
              h('span', null, '日程与随手办'),
              h('div', {className: 'muse-hairline-actions'},
                h('span', {className: 'muse-section-note'}, `${model.stage4Timeline.length} 项待处理`),
                onMuseAct ? h('button', {
                  type: 'button',
                  className: 'muse-btn-link',
                  'data-muse-reminder-add-toggle': true,
                  onClick: () => setAddingReminder(v => !v),
                }, addingReminder ? '收起' : '+ 记一条') : null)),
            addingReminder ? h('form', {className: 'muse-reminder-inline-form', onSubmit: submitReminder},
              h('input', {
                type: 'text',
                className: 'muse-input',
                placeholder: '想提醒自己什么？',
                value: reminderDraft,
                disabled: busy,
                autoFocus: true,
                onChange: e => setReminderDraft(e.target.value),
              }),
              h('button', {type: 'submit', className: 'muse-btn-primary muse-compact-button', disabled: busy || !reminderDraft.trim()}, '记下')) : null,
            model.stage4Timeline.length ? [
              ...timedAgenda.map(row => h(Stage4TimelineRow, {
                key: `${row.kind}:${row.id}`, row, busy, showsTime: true, onOpenSession: onViewDetails, onAsk: onCarryPrompt ?? onAsk, onMuseAct,
              })),
              ...(untimedAgenda.length ? [
                timedAgenda.length ? h('div', {key: 'untimed-head', className: 'muse-agenda-subhead'}, '随手办') : null,
                ...untimedAgenda.map(row => h(Stage4TimelineRow, {
                  key: `${row.kind}:${row.id}`, row, busy, showsTime: false, onOpenSession: onViewDetails, onAsk: onCarryPrompt ?? onAsk, onMuseAct,
                })),
              ] : []),
            ] : h('p', {className: 'muse-rail-empty'},
              model.today.sourcesPhase === 'reading' ? '正在核对日程…' : '今天没有待处理的日程或随手办。')) : h('div', {className: 'muse-rail-group'},
            h('h3', {className: 'muse-rail-title'},
              h('span', null, '今日日程'),
              model.events.length ? h('span', {className: 'muse-section-note'}, `${model.events.length} 场`) : null),
            model.events.length > 0
              ? model.events.map(ev => h('div', {key: ev.id, className: 'muse-timeline-item'},
                h('div', {className: 'muse-timeline-time'}, ev.location ? `${ev.timeText} · ${ev.location}` : ev.timeText),
                h('div', {className: 'muse-timeline-text'}, ev.title)))
              : h('p', {className: 'muse-rail-empty'},
                model.today.sourcesPhase === 'reading'
                  ? '正在轻声核对主日历…'
                  : '主日历今天空着，或者还没在「连接」页授权日历。')),
          model.today.promises.length > 0 ? h('div', {className: 'muse-rail-group'},
            h('h3', {className: 'muse-rail-title'},
              h('span', null, '答应过的事'),
              h('span', {className: 'muse-section-note'}, `${model.today.promises.length} 项`)),
            model.today.promises.map(row => h('div', {key: row.id, className: 'muse-hairline-row'},
              h('div', {className: 'muse-hairline-main'},
                h('div', {className: 'muse-hairline-title'}, row.what),
                h('div', {className: 'muse-hairline-sub'}, `${row.whenText ? `${row.whenText} · ` : ''}${row.from || '来源'} · ${row.note}`)),
              h('div', {className: 'muse-hairline-actions'},
                row.dispatch
                  ? h('button', {type: 'button', className: 'muse-btn-link', disabled: busy, onClick: () => onAction?.({type: 'dispatch_promise', promiseId: row.id, what: row.what})}, '派去跟进')
                  : h('button', {type: 'button', className: 'muse-btn-link', onClick: () => onAsk?.(`帮我看一下「${row.what}」现在推进得怎样了。`)}, '查看'))))) : null),
        h('section', {className: 'muse-section muse-workspace-section', 'aria-label': '在推进的工作区'},
          h('div', {className: 'muse-section-head'},
            h('h3', {className: 'muse-section-title'}, model.mode === 'synergy' ? '在推进的项目与协同里程碑' : '在推进的本地工作区'),
            h('button', {type: 'button', className: 'muse-btn-link', onClick: () => onOpenWorkspacePicker?.()}, '选关注文件夹')),
          model.workspaceRows.length > 0
            ? model.workspaceRows.map(row => h('div', {key: row.key, className: 'muse-hairline-row', 'data-muse-workspace-row': row.key},
              h('div', {className: 'muse-hairline-main'},
                h('div', {className: 'muse-hairline-title'}, row.title),
                h('div', {className: 'muse-hairline-sub'}, `${row.statusText}${row.summary ? ` · ${row.summary}` : ''}`)),
              h('div', {className: 'muse-hairline-actions'},
                row.projectId
                  ? h('button', {type: 'button', className: 'muse-btn-link', onClick: () => onOpenProject?.(row.projectId)}, '打开项目')
                  : null,
                h('button', {type: 'button', className: 'muse-btn-link', onClick: () => onAsk?.(row.askPrompt)}, '问 Dot'))))
            : h('p', {className: 'muse-rail-empty'}, '还没有勾选要跟踪的工作区文件夹。点右上角「选关注文件夹」，Dot 会把项目会话进度汇总到这里。'))));
  }

  function SessionRow({session, busy, isExpanded, onToggle, onApproved, onOpenSession, onMuseAct}) {
    const {id, archived, approvedOnce, workspaceTitle, progressLabel} = session;
    const historical = archived || (session.historyOnly && !isExpanded);
    const toggle = () => onToggle(session);
    return h('div', {className: 'muse-session-row', 'data-muse-session-id': id},
      h('button', {type: 'button', className: historical ? 'muse-session-open' : 'muse-session-open muse-session-toggle muse-dossier-link',
        ...(historical ? {'data-muse-session-open': id, onClick: () => onOpenSession?.(id)} : {
          'data-muse-session-toggle': id, 'aria-expanded': isExpanded,
          'aria-label': `${isExpanded ? '收起' : '打开'}${session.title}的会话`, onClick: toggle,
        }),
      },
      h('span', {className: 'muse-thread-title'}, session.title),
      h('span', {className: 'muse-session-meta'}, [
        `工作区 ${workspaceTitle}`,
        session.peerDeviceName && `${session.peerDeviceName}${session.peerOnline === false ? '（待机休眠）' : ''}`,
        approvedOnce && '已允许一次',
        progressLabel,
      ].filter(Boolean).join(' · ')),
      session.whyHere && !approvedOnce ? h('span', {className: 'muse-thread-body muse-session-summary'}, cleanPlainMarkdown(session.whyHere)) : null),
      h('div', {className: 'muse-session-row-actions'},
        session.historyOnly ? h('span', {className: 'muse-session-meta'}, '已回复') : archived ? h('button', {type: 'button', className: 'muse-btn-link muse-compact-button', 'data-muse-session-reopen': id,
          disabled: busy, onClick: () => onMuseAct?.({action: 'dossier_act', id, operation: 'reopen'}),
        }, '恢复') : [
          h(SessionPrimaryAction, {key: 'primary', session, busy, onMuseAct, onApproved, onOpenSession}),
          session.status === 'prebake' ? h(PrebakeDismiss, {key: 'dismiss', session, busy, onMuseAct})
            : approvedOnce ? h('button', {key: 'receipt', type: 'button', className: 'muse-btn-link',
              'data-muse-approval-receipt': id, 'aria-expanded': isExpanded, onClick: toggle}, '查看会话 ›')
            : session.pendingApproval ? null : h('button', {key: 'complete', type: 'button',
              className: 'muse-btn-link', 'data-muse-session-complete': id, disabled: busy,
              onClick: () => onMuseAct?.({action: 'dossier_act', id, operation: 'complete'}),
            }, '办结'),
        ]));
  }

  function SessionThread({session, detail, draft, busy, onDraft, onReply, onOpenSession, onClose}) {
    const composingRef = React.useRef(false);
    const formRef = React.useRef(null);
    const sendingRef = React.useRef(false);
    const {id} = session;
    const messages = detail?.messages ?? session.messages;
    React.useEffect(() => {
      const form = formRef.current;
      const scroll = form?.closest('.muse-scroll');
      if (!scroll) return;
      const overlap = form.getBoundingClientRect().bottom + 32 - scroll.getBoundingClientRect().bottom;
      if (overlap > 0) scroll.scrollTop += Math.ceil(overlap);
      else if (form.getBoundingClientRect().top < scroll.getBoundingClientRect().top) {
        form.scrollIntoView?.({block:'nearest'});
      }
      const log = form.parentElement?.querySelector('.muse-session-log');
      if (log) log.scrollTop = log.scrollHeight;
    }, [id, detail, session.approvedOnce]);
    const composing = event => composingRef.current || event.nativeEvent?.isComposing ||
      event.keyCode === 229 || event.nativeEvent?.keyCode === 229;
    return h('div', {className: 'muse-session-proof', 'data-muse-session-thread': id},
      h('div', {className: 'muse-session-target'},
        h('span', {className: 'muse-session-meta'}, `正在回复「${session.title}」`),
        h('button', {type: 'button', className: 'muse-btn-link', onClick: onClose}, '收起')),

      session.approvedOnce ? h('p', {className: 'muse-session-execution'}, '已允许一次 · 事项继续推进') : null,
      h('div', {role: 'log', 'aria-label': '最近会话', className: 'muse-session-log'},
        session.whyHere && !messages.length ? h('p', null, cleanPlainMarkdown(session.whyHere)) : null,
        ...messages.map((message, index) => h('p', {key: message.id ?? index},
          h('strong', null, message.role === 'user' ? '你' : 'Dot'), ' ', message.text))),
      detail?.error ? h('p', {role: 'alert'}, detail.error) : null,
      detail?.receipt ? h('p', {role: 'status', className: 'muse-session-meta'}, detail.receipt) : null,
      h('form', {className: 'muse-session-inline-form', 'data-muse-session-form': id, ref: formRef,
        onSubmit: async event => {
          event.preventDefault();
          if (composing(event) || busy || sendingRef.current || !draft.trim()) return;
          sendingRef.current = true;
          try { await onReply(id, draft.trim()); } finally { sendingRef.current = false; }
        },
      },
      h('input', {type: 'text', className: 'muse-input', 'data-muse-session-reply-input': id, maxLength: 600,
        'aria-label': `回复${session.title}`, placeholder: '接着这件事说…', value: draft, disabled: busy,
        onChange: event => onDraft(id, event.target.value),
        onCompositionStart: () => { composingRef.current = true; },
        onCompositionEnd: () => { composingRef.current = false; },
        onKeyDown: event => { if (event.key === 'Enter' && composing(event)) event.preventDefault(); },
      }),
      h('button', {type: 'submit', className: 'muse-btn-outline muse-compact-button', 'data-muse-session-reply-send': id,
        disabled: busy || !draft.trim()}, '发送'),
      h('button', {type: 'button', className: 'muse-btn-link', 'data-muse-session-open': id,
        onClick: () => onOpenSession?.(id)}, '打开完整会话 ›')));
  }

  function MuseSessionsView({model, busy, onAsk, onMuseAct, onOpenSession, threads}) {
    const {expandedId, setExpandedId, replyDrafts, setReplyDrafts, sessionDetails, setSessionDetails, reads} = threads;
    const [approvedMap, setApprovedMap] = React.useState({});
    const approvedRequests = React.useRef(new Map());
    const onApproved = session => {
      approvedRequests.current.set(session.id, session.pendingApproval);
      setApprovedMap(previous => ({...previous, [session.id]: true}));
    };
    const onDraft = (id, text) => setReplyDrafts(previous => ({...previous, [id]: text}));
    const read = async session => {
      const {id, updatedAt} = session;
      if ((sessionDetails[id]?.updatedAt === updatedAt && sessionDetails[id]?.messages) || reads.current.has(id)) return;
      const token = {};
      reads.current.set(id, token);
      try {
        const result = await onMuseAct?.({action: 'session_read', id});
        if (reads.current.get(id) !== token) return;
        const detail = result?.session?.id === id ? {...result.session, updatedAt}
          : {error: result?.error || '暂时读不到会话，可打开完整会话查看。'};
        setSessionDetails(previous => ({...previous, [id]: detail}));
      } finally { if (reads.current.get(id) === token) reads.current.delete(id); }
    };
    const onToggle = async session => {
      if (expandedId === session.id) { setExpandedId(null); return; }
      setExpandedId(session.id);
      await read(session);
    };
    const current = model.carouselCards.find(row => row.id === expandedId);
    React.useEffect(() => {
      if (current && !busy && !sessionDetails[current.id]?.error) void read(current);
    }, [expandedId, current?.updatedAt, busy]);
    const onReply = async (id, text) => {
      reads.current.delete(id);
      const update = patch => setSessionDetails(prev => ({...prev, [id]: {...prev[id], ...patch}}));
      update({error: '', receipt: '正在发送…'});
      let result;
      try { result = await onMuseAct?.({action: 'session_reply', id, text}); } catch {}
      if (!result?.ok || (result.session && result.session.id !== id)) {
        update({receipt: '', error: result?.error || '还未确认送达，草稿已保留。可打开完整会话核对。'});
        return;
      }
      setReplyDrafts(previous => previous[id]?.trim() === text ? {...previous, [id]: ''} : previous);
      const messages = result.session?.messages?.length ? [...result.session.messages] : [...(sessionDetails[id]?.messages ?? [])];
      const hasReply = Boolean(result.reply && messages.at(-1)?.role === 'assistant' && messages.at(-1)?.text === result.reply);
      if (result.reply && !hasReply) {
        if (messages.at(-1)?.role !== 'user' || messages.at(-1)?.text !== text) messages.push({role:'user', text});
        messages.push({role:'assistant', text: result.reply});
      }
      update({...result.session, messages, updatedAt: result.session?.updatedAt ?? current?.updatedAt,
        receipt: result.reply ? '' : '已发送到这条会话。', error: ''});
    };
    // A later approval for the same session must have its own decision.
    const withReceipt = session => {
      if (session.status === 'done' || session.status === 'quiet') return session;
      const approved = approvedRequests.current.get(session.id);
      const pending = session.pendingApproval;
      const matches = approvedMap[session.id] && (!pending || (approved?.id === pending.id && approved?.callId === pending.callId));
      return matches || session.approvedOnce
        ? {...session, status: 'run', approvedOnce: true, pendingApproval: null} : session;
    };
    const groups = Object.keys(approvedMap).length || model.carouselCards.some(session => session.approvedOnce)
      ? groupSessionsByStatus(model.carouselCards.map(withReceipt)) : model.statusGroups;
    const synergyMilestones = model.mode === 'synergy' && Array.isArray(model.superagent?.milestones)
      ? model.superagent.milestones : [];
    const counts = Object.fromEntries(groups.map(group => [group.id, group.items.length]));
    const summary = [
      {status: 'wait', label: '待拍板'},
      {status: 'run', label: '跟进中'},
      {status: 'prebake', label: '预办'},
    ].filter(item => counts[item.status]);
    return h('div', {className: 'muse-stage-narrow'},
      h('section', {className: 'muse-hero'},
        h('p', {className: 'muse-kicker'}, '本地工作区'),
        h('h1', {className: 'muse-greeting'}, model.proactiveSettings ? '在办事项' : `眼下在办，${model.carouselCards.length} 个会话`),
        model.proactiveSettings && summary.length
          ? h('p', {className: 'muse-session-meta muse-status-overview'},
            ...summary.map(item => h(SessionStatus, {key: item.status, session: {...item, statusLabel: `${counts[item.status]} ${item.label}`}})))
          : null),
      groups.length ? groups.map(group => h('section', {key: group.id, className: 'muse-session-group', 'data-muse-status-group': group.id},
        h('h2', {className: 'muse-session-group-title'}, h(SessionStatus, {session: {status: group.status, statusLabel: group.title}})),
        ...group.items.map(session => h('article', {key: session.id},
          h(SessionRow, {session, busy, isExpanded: expandedId === session.id, onToggle, onApproved, onMuseAct, onOpenSession}),
          expandedId === session.id ? h(SessionThread, {session, detail: sessionDetails[session.id],
            draft: replyDrafts[session.id] ?? '', busy, onDraft, onReply, onOpenSession, onClose: () => setExpandedId(null)}) : null))))
        : (!synergyMilestones.length ? h('p', {className: 'muse-rail-empty'}, '眼下没有在办会话。') : null),
      synergyMilestones.length ? h('section', {className: 'muse-session-group', 'data-muse-synergy-group': true},
        h('h2', {className: 'muse-session-group-title'}, h(SessionStatus, {session: {status: 'wait', statusLabel: '协同看板事项'}})),
        ...synergyMilestones.map(ms => {
          const desc = cleanPlainMarkdown(ms.summary || (ms.checklist ? `清单进度 ${ms.checklist.done}/${ms.checklist.total}，等待你的验收结论。` : '协同任务已提交成果，等待你的验收或下一句指示。'));
          return h('article', {key: `ms-${ms.id}`, className: 'muse-session-row'},
            h('div', {className: 'muse-session-open'},
              h('span', {className: 'muse-thread-title'}, ms.title),
              h('span', {className: 'muse-session-meta'}, `SuperAgent 协同 · ${ms.blocked ? '需要你解卡' : '待你验收'}`),
              desc ? h('span', {className: 'muse-thread-body muse-session-summary'}, desc) : null),
            onAsk ? h('div', {className: 'muse-session-row-actions'},
              h('button', {
                type: 'button',
                className: 'muse-btn-link',
                disabled: busy,
                onClick: () => onAsk(`请对照「${ms.title}」的当前状态帮我核对关键验收点，我还需要注意什么？`),
              }, '聊聊')) : null);
        })) : null,
      h('details', {className: 'muse-more-disclosure', 'data-muse-session-archive': true},
        h('summary', null, `查看历史会话（${model.archivedSessions.length}）`),
        model.archivedSessions.length
          ? model.archivedSessions.map(session => h(SessionRow, {key: session.id, session, busy, onOpenSession, onMuseAct}))
          : h('p', {className: 'muse-rail-empty'}, '还没有历史会话。')));
  }

  function useThreadState(model, threadCache, conversationOpen, onToggleConversation) {
    // Keep one owner across tabs. Drafts and the active id survive navigation to
    // the host and back. Conversation text is always read from the source.
    const [selection, select] = React.useState(threadCache?.selected ?? null);
    const [replyDrafts, saveDrafts] = React.useState(threadCache?.drafts ?? {});
    const [sessionDetails, setSessionDetails] = React.useState({});
    const reads = React.useRef(new Map());
    const selected = (model.carouselCards ?? []).find(row => row.id === selection) ??
      (model.archivedSessions ?? []).find(row => row.id === selection && row.historyOnly);
    const expandedId = selected?.id ?? null;
    const setExpandedId = id => {
      if (threadCache) threadCache.selected = id;
      if (id && conversationOpen) onToggleConversation?.(false);
      select(id);
    };
    const setReplyDrafts = update => {
      if (!threadCache) return saveDrafts(update);
      threadCache.drafts = update(threadCache.drafts);
      saveDrafts(threadCache.drafts);
    };
    const threads = {expandedId, setExpandedId, replyDrafts, setReplyDrafts, sessionDetails, setSessionDetails, reads};
    // Keep the last answer readable until the user closes the thread.
    const threadModel = !selected?.historyOnly ? model : {...model,
      carouselCards: [selected, ...model.carouselCards], statusGroups: groupSessionsByStatus([selected, ...model.carouselCards]),
      archivedSessions: model.archivedSessions.filter(row => row.id !== selected.id)};
    return {threads, threadModel};
  }

  function StandaloneThreads(props) {
    const {threads, threadModel} = useThreadState(props.model);
    return h(MuseSessionsView, {...props, model: threadModel, threads});
  }

  function MuseThreadsView({model, onAsk, busy, onMuseAct, onOpenSession, threads}) {
    const [filter, setFilter] = React.useState('all');
    if (model.v10) return h(threads ? MuseSessionsView : StandaloneThreads, {model, busy, onAsk, onMuseAct, onOpenSession, threads});
    const filters = [
      {id: 'all', label: '全部脉络'},
      {id: 'attention', label: '等待与承诺'},
      {id: 'workspace', label: '日程与工作区'},
      {id: 'memory', label: '记忆随手记'},
    ];
    const rows = filter === 'all' ? model.threads : model.threads.filter(item => item.group === filter);

    return h('div', {className: 'muse-stage-narrow'},
      h('section', {className: 'muse-hero'},
        h('p', {className: 'muse-kicker'}, '跨来源时间脉络'),
        h('h1', {className: 'muse-greeting'}, '近期事情是怎么连起来的'),
        h('p', {className: 'muse-subline'}, '把日历、答应过的事、工作区会话与你的随口便签按同一条时间线摊开。')),
      h('div', {className: 'muse-filter-bar', role: 'tablist', 'aria-label': '脉络筛选'},
        ...filters.map(item => h('button', {
          key: item.id,
          type: 'button',
          className: `muse-chip${filter === item.id ? ' active' : ''}`,
          onClick: () => setFilter(item.id),
        }, item.label))),
      rows.length > 0
        ? h('div', null, ...rows.map(item => h('article', {key: item.id, className: 'muse-thread-item'},
          h('div', {className: 'muse-thread-kicker'},
            h('span', {className: 'muse-focus-source'}, item.source),
            h('span', null, item.badge),
            item.timeText ? h('time', null, item.timeText) : null),
          h('h2', {className: 'muse-thread-title'}, item.title),
          item.body ? h('p', {className: 'muse-thread-body'}, item.body) : null,
          item.askPrompt
            ? h('button', {type: 'button', className: 'muse-btn-link', onClick: () => onAsk?.(item.askPrompt)}, '带入下方对话追问')
            : null)))
        : h('p', {className: 'muse-rail-empty'}, '这一栏暂时还没有新的跨来源动态；打开「连接」页接上几个来源或工作区，这里会自然长出脉络。'));
  }

  function MuseUndoBar({undoBanner, onMuseAct, onDismissUndo}) {
    const {token, message, kind} = undoBanner;
    return h('div', {className: 'muse-undo-bar', role: 'status', 'data-muse-undo-bar': true},
      h('span', null, message || '已更新。'),
      h('div', {className: 'muse-hairline-actions'},
        token ? h('button', {
          type: 'button',
          className: 'muse-btn-link',
          'data-muse-undo-btn': true,
          onClick: () => onMuseAct?.(kind === 'dossier'
            ? {action: 'dossier_undo', undoToken: token}
            : {action: 'profile_undo', token}),
        }, '撤回') : null,
        h('button', {type: 'button', className: 'muse-btn-link', onClick: () => onDismissUndo?.()}, '知道了')));
  }

  function MemoryEvidence({item, busy, onMuseAct}) {
    const [draft, setDraft] = React.useState(null);
    const composing = React.useRef(false);
    const save = async event => {
      event.preventDefault();
      const text = draft?.trim();
      if (!text || busy || composing.current) return;
      const result = await onMuseAct?.({action: 'memory_item', id: item.id, text});
      if (result?.ok) setDraft(null);
    };
    return h('details', {className: 'muse-memory-evidence', 'data-muse-note-id': item.id},
      h('summary', {className: item.active === false ? 'muse-memory-paused' : undefined},
        h('span', {className: 'muse-memory-summary-main'},
          h('span', {className: 'muse-memory-text'}, cleanPlainMarkdown(item.text)),
          item.tagBadge ? h('span', {className: 'muse-memory-badge'},
            h('span', {className: 'muse-session-dot is-ai-inline', 'aria-hidden': true}), item.tagBadge) : null,
          item.active === false ? h('span', {className: 'muse-section-note'}, '已暂停') : null),
        h('span', {className: 'muse-memory-proof-link'}, '查看记忆出处')),
      h('div', {className: 'muse-memory-proof'},
        item.quote ? h('blockquote', null, item.quote) : null,
        h('p', {className: 'muse-hairline-sub'},
          [item.quoteSource || item.provenance, item.quotedInVerified ? '已核对原话' : ''].filter(Boolean).join(' · ')),
        item.replacedOld ? h('p', {className: 'muse-hairline-sub'}, `此前记的是：${item.replacedOld}`) : null,
        item.effect ? h('p', {className: 'muse-hairline-sub'}, item.effect) : null,
        h('div', {className: 'muse-focus-actions'},
          h('button', {
            type: 'button', className: 'muse-btn-outline muse-compact-button',
            'data-muse-memory-toggle': item.id, disabled: busy,
            onClick: () => onMuseAct?.({action: 'memory_item', id: item.id, active: item.active === false}),
          }, item.active === false ? '恢复生效' : '暂停生效'),
          h('button', {
            type: 'button', className: 'muse-btn-link',
            onClick: () => setDraft(item.text),
            'aria-expanded': draft !== null,
          }, '开口改一句'),
          h('button', {
            type: 'button', className: 'muse-btn-link danger',
            'data-muse-note-delete': item.id, disabled: busy,
            onClick: () => onMuseAct?.({action: 'memory_item', id: item.id, remove: true}),
          }, '彻底忘掉')),
        draft !== null ? h('form', {className: 'muse-note-composer muse-memory-edit', onSubmit: save},
          h('input', {
            className: 'muse-input', type: 'text', value: draft, autoFocus: true, maxLength: 240,
            'aria-label': '改写这条记忆',
            onChange: event => setDraft(event.target.value),
            onCompositionStart: () => { composing.current = true; },
            onCompositionEnd: () => { composing.current = false; },
            onKeyDown: event => {
              if (event.key === 'Enter' && (composing.current || event.nativeEvent?.isComposing || event.keyCode === 229)) {
                event.preventDefault();
              }
            },
          }),
          h('button', {type: 'submit', className: 'muse-btn-primary', disabled: busy || !draft.trim()}, '保存'),
          h('button', {type: 'button', className: 'muse-btn-outline', onClick: () => setDraft(null)}, '取消')) : null));
  }

  function MemoryLedger({model, busy, onMuseAct}) {
    const flomo = model.connectorGroups.find(group => group.id === 'external_apps')?.items.find(row => row.id === 'flomo');
    const digestCompleted = ['sent', 'quiet'].includes(model.digest.lastStatus);
    const existingItems = model.stage4Memory ? model.legacyMemoryItems : model.memoryItems;
    const existingRows = existingItems.map(item => h('article', {
      key: item.id, className: 'muse-hairline-row', 'data-muse-note-id': item.id,
    },
      h('button', {
        type: 'button',
        className: `muse-session-open${item.active === false ? ' muse-memory-paused' : ''}`,
        'data-muse-memory-toggle': item.id,
        'aria-pressed': item.active !== false,
        disabled: busy,
        onClick: () => onMuseAct?.({action: 'memory_item', id: item.id, active: item.active === false}),
      },
      h('span', {className: 'muse-memory-text'}, item.text),
      h('span', {className: 'muse-hairline-sub'}, [item.provenance, item.effect, item.active === false ? '已暂停' : ''].filter(Boolean).join(' · '))),
      h('button', {
        type: 'button', className: 'muse-btn-link danger', 'data-muse-note-delete': item.id,
        disabled: busy, onClick: () => onMuseAct?.({action: 'memory_item', id: item.id, remove: true}),
      }, '忘掉')));
    const hasAnyBucketItems = model.memoryGroups.some(group => group.items.length > 0);
    const visibleBuckets = hasAnyBucketItems
      ? model.memoryGroups.filter(group => group.items.length > 0)
      : model.memoryGroups;
    return [
      model.stage4Memory ? h('div', {key: 'stage4-memory', className: 'muse-memory-groups'},
        ...visibleBuckets.map(group => h('section', {key: group.id, className: 'muse-section muse-memory-bucket', 'data-muse-memory-group': group.id},
          h('h3', {className: 'muse-trait-group-title'}, group.label),
          group.items.length
            ? group.items.map(item => h(MemoryEvidence, {key: item.id, item, busy, onMuseAct}))
            : h('p', {className: 'muse-rail-empty'}, '暂未记下。')))) : null,
      h('section', {key: 'routines', className: 'muse-section'},
        h('h2', {className: 'muse-section-title'}, '例行守候'),
        model.routines.length
          ? model.routines.map(routine => {
            const cleanDesc = cleanRoutineSummary(routine);
            const metaLine = [routine.scheduleLabel, cleanDesc].filter(Boolean).join(' · ');
            const cleanReceipt = routine.lastReceipt ? cleanRoutineReceipt(routine.lastReceipt) : '';
            return h('article', {key: routine.id, className: 'muse-hairline-row', 'data-muse-routine-id': routine.id},
              h('div', {className: 'muse-hairline-main'},
                h('h3', {className: 'muse-routine-title'}, routine.title),
                metaLine ? h('p', {className: 'muse-hairline-sub'}, metaLine) : null,
                cleanReceipt
                  ? h('p', {className: `muse-routine-receipt${routine.id === 'daily-digest' && digestCompleted ? ' is-done' : ''}`},
                    cleanReceipt)
                  : null),
              h('div', {className: 'muse-hairline-actions'},
                h('button', {
                  type: 'button',
                  className: 'muse-btn-link',
                  'data-muse-routine-toggle': routine.id,
                  'aria-pressed': routine.active === true,
                  disabled: busy,
                  onClick: () => onMuseAct?.({action: 'routine_toggle', id: routine.id, active: !routine.active}),
                }, routine.active ? '暂停守候' : '已暂停 · 恢复')));
          })
          : h('p', {className: 'muse-rail-empty'}, '还没有设定例行。')),
      existingRows.length || flomo?.enabled && flomo.connected || !model.stage4Memory
        ? h('section', {key: 'memory', className: 'muse-section'},
        h('div', {className: 'muse-section-head'},
          h('h2', {className: 'muse-section-title'}, model.stage4Memory ? '其他来源记忆' : '对话与工作区沉淀的记忆'),
          flomo?.enabled && flomo.connected ? h('button', {
            type: 'button',
            className: 'muse-btn-link',
            disabled: busy,
            onClick: () => onMuseAct?.({action: 'flomo_memory_refresh'}),
          }, '取回最近的 flomo 笔记') : null),
        existingRows.length ? existingRows : h('p', {className: 'muse-rail-empty'}, '在上方记下一条偏好或分寸。')) : null,
    ];
  }

  function MuseMemoryView({model, busy, undoBanner, onMuseAct, onDismissUndo, onAsk}) {
    const [noteDraft, setNoteDraft] = React.useState('');
    const [memoryCategory, setMemoryCategory] = React.useState(null);
    const category = memoryCategory ?? (model.stage4Memory ? 'working_style' : 'preference');
    const [alsoQueue, setAlsoQueue] = React.useState(false);
    const [editingCat, setEditingCat] = React.useState(null);
    const [editingTraitId, setEditingTraitId] = React.useState(null);
    const [traitLabel, setTraitLabel] = React.useState('');
    const [traitValue, setTraitValue] = React.useState('');
    const composing = React.useRef(false);

    const submitNote = async () => {
      const text = noteDraft.trim();
      if (!text || busy) return;
      const result = await onMuseAct?.(model.memoryItems
        ? {action: 'memory_item', text, category, sourceKind: 'manual'}
        : {action: 'profile_add_note', text, category: 'note', source: 'desktop'});
      if (result?.ok === false || result === null) return;
      setNoteDraft(current => current === noteDraft ? '' : current);
      if (alsoQueue && model.mode === 'synergy') {
        await onMuseAct?.({action: 'superagent_pending', text, title: text.slice(0, 48)});
      }
    };

    const startEdit = (category, existing = null) => {
      setEditingCat(category);
      setEditingTraitId(existing?.id ?? null);
      setTraitLabel(existing?.label || (category === 'rhythm' ? '作息节律' : category === 'tone' ? '沟通语气' : category === 'focus' ? '当前重心' : '顺手偏好'));
      setTraitValue(existing?.value || '');
    };

    const saveTrait = async category => {
      const label = traitLabel.trim();
      const value = traitValue.trim();
      if (!label || !value || busy) return;
      setEditingCat(null);
      await onMuseAct?.({action: 'profile_set_trait', ...(editingTraitId ? {id: editingTraitId} : {}), category, label, value});
    };

    return h('div', {className: 'muse-stage-narrow'},
      undoBanner ? h(MuseUndoBar, {undoBanner, onMuseAct, onDismissUndo}) : null,
      h('article', {className: 'muse-portrait-sheet'},
        h('header', {className: 'muse-sheet-header'},
          h('p', {className: 'muse-kicker'}, '个人工作区'),
          h('h1', {className: 'muse-greeting'}, '关于你的记忆'),
          model.stage4Memory ? h('div', {className: 'muse-subline muse-memory-masthead-sub'},
            h('span', null, `${model.memoryGroups.reduce((count, group) => count + group.items.length, 0)} 条生效的记忆，${model.routines.length} 项守候。`),
            h('span', {className: 'muse-memory-budget', 'data-muse-memory-budget': true},
              model.memoryBytes === null ? '4 KB' : `${(model.memoryBytes / 1024).toFixed(1)} / 4 KB`)) : null,
          !model.memoryItems ? h('p', {className: 'muse-subline'}, '随时改写或忘掉已经记下的偏好、节律与随记。') : null),
        h('div', {className: 'muse-note-composer'},
          model.memoryItems ? h('select', {
            className: 'muse-inline-select',
            'aria-label': '记忆类型',
            value: category,
            disabled: busy,
            onChange: event => setMemoryCategory(event.target.value),
          },
          ...(model.stage4Memory ? MEMORY_BUCKETS : [
            {id: 'preference', label: '偏好'}, {id: 'boundary', label: '分寸'}, {id: 'note', label: '随记'},
          ]).map(item => h('option', {key: item.id, value: item.id}, item.label))) : null,
          h('input', {
            type: 'text',
            className: 'muse-input',
            value: noteDraft,
            'data-muse-note-input': true,
            'aria-label': '记下一条偏好或随记',
            placeholder: model.memoryItems ? '顺口记一条偏好或分寸…' : '顺口记下一句话，比如：下周三出差一天，上午别排深思考任务…',
            onChange: event => setNoteDraft(event.target.value),
            onCompositionStart: () => { composing.current = true; },
            onCompositionEnd: () => { composing.current = false; },
            onKeyDown: event => {
              if (event.key === 'Enter' && !event.shiftKey) {
                if (composing.current || event.nativeEvent?.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                void submitNote();
              }
            },
          }),
          h('button', {
            type: 'button',
            className: 'muse-btn-primary',
            'data-muse-note-save': true,
            disabled: busy || !noteDraft.trim(),
            onClick: () => void submitNote(),
          }, '记下来')),
        model.mode === 'synergy' && noteDraft.trim().length > 0
          ? h('label', {style: {display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--dot-muted)', marginBottom: 18}},
            h('input', {type: 'checkbox', checked: alsoQueue, onChange: event => setAlsoQueue(event.target.checked)}),
            '这条顺口如果是工程任务，同时放进 SuperAgent「待确认」栏')
          : null,
        model.memoryItems ? h(MemoryLedger, {model, busy, onMuseAct}) : null,
        h(model.memoryItems ? 'details' : 'div', {className: model.memoryItems ? 'muse-more-disclosure' : undefined},
        model.memoryItems ? h('summary', null, '编辑分类偏好') : null,
        ...model.traitGroups.map(group => h('section', {key: group.category, className: 'muse-trait-group'},
          h('div', {style: {display: 'flex', justifyContent: 'space-between', alignItems: 'baseline'}},
            h('h3', {className: 'muse-trait-group-title'}, `${group.label} · ${group.hint}`),
            h('button', {type: 'button', className: 'muse-btn-link', onClick: () => startEdit(group.category)}, '新增')),
          group.items.length > 0
            ? group.items.map(item => h('div', {key: item.id, className: 'muse-trait-row'},
              h('div', null,
                h('span', {className: 'muse-trait-label'}, item.label),
                h('div', {className: 'muse-trait-value'}, item.value)),
              h('div', {className: 'muse-hairline-actions'},
                h('button', {type: 'button', className: 'muse-btn-link', onClick: () => startEdit(group.category, item)}, '改一下'),
                h('button', {type: 'button', className: 'muse-btn-link danger', disabled: busy, onClick: () => onMuseAct?.({action: 'profile_remove_trait', id: item.id})}, '忘掉'))))
            : h('p', {className: 'muse-rail-empty'}, '还没有写下这条偏好。'),
          editingCat === group.category
            ? h('div', {className: 'muse-note-composer', style: {marginTop: 10}},
              h('input', {type: 'text', className: 'muse-input', style: {flex: '0 1 140px'}, value: traitLabel, placeholder: '条目名', onChange: event => setTraitLabel(event.target.value)}),
              h('input', {type: 'text', className: 'muse-input', value: traitValue, placeholder: '希望 Dot 怎么配合你', onChange: event => setTraitValue(event.target.value)}),
              h('button', {type: 'button', className: 'muse-btn-primary', disabled: busy, onClick: () => void saveTrait(group.category)}, '保存'),
              h('button', {type: 'button', className: 'muse-btn-outline', onClick: () => setEditingCat(null)}, '取消'))
            : null)),
        model.profile.traits.length === 0
          ? h('div', {style: {marginBottom: 18}},
            h('span', {className: 'muse-section-note'}, '不想从零打字？选一条常用默契直接写入：'),
            h('div', {className: 'muse-preset-row'},
              ...TRAIT_PRESETS.map(preset => h('button', {
                key: preset.label,
                type: 'button',
                className: 'muse-chip',
                disabled: busy,
                onClick: () => onMuseAct?.({action: 'profile_set_trait', ...preset}),
              }, `+ ${preset.label}：${preset.value}`))))
          : null),
        !model.memoryItems ? h('section', {className: 'muse-section'},
          h('div', {className: 'muse-section-head'},
            h('h3', {className: 'muse-section-title'}, `近期顺口记下的事（${model.profile.notes.length}）`),
            h('span', {className: 'muse-section-note'}, '删除后 2 分钟内随时可以撤回')),
          model.profile.notes.length > 0
            ? model.profile.notes.map(note => h('div', {key: note.id, className: 'muse-hairline-row', 'data-muse-note-id': note.id},
              h('div', {className: 'muse-hairline-main'},
                h('div', {className: 'muse-hairline-title'}, note.text),
                h('div', {className: 'muse-hairline-sub'}, `${note.source === 'wechat' ? '微信顺口记' : note.source === 'agent' ? '对话顺手记' : '桌面随记'} · 刚才或近期记下`)),
              h('div', {className: 'muse-hairline-actions'},
                h('button', {type: 'button', className: 'muse-btn-link', onClick: () => onAsk?.(`基于我记下的「${note.text}」，今天我要准备什么？`)}, '聊聊'),
                h('button', {
                  type: 'button',
                  className: 'muse-btn-link danger',
                  'data-muse-note-delete': note.id,
                  disabled: busy,
                  onClick: () => onMuseAct?.({action: 'profile_delete_note', id: note.id}),
                }, '忘掉'))))
            : h('p', {className: 'muse-rail-empty'}, '在上方输入一句行程、心情或边界规则，Dot 会记住。')) : null,
        Array.isArray(model.staleProjectMemories) && model.staleProjectMemories.length > 0
          ? h('section', {className: 'muse-section', 'data-muse-stale-memories': true},
            h('div', {className: 'muse-section-head'},
              h('h3', {className: 'muse-section-title'}, `项目旧账核对建议（${model.staleProjectMemories.length}）`),
              h('span', {className: 'muse-section-note'}, '代码或进展似乎已收口；Dot 不擅自删记忆，由你点一下决定')),
            ...model.staleProjectMemories.map(item => h('div', {key: `${item.projectRoot}::${item.id}`, className: 'muse-hairline-row', 'data-muse-stale-id': item.id},
              h('div', {className: 'muse-hairline-main'},
                h('div', {className: 'muse-hairline-title'}, `[${item.projectLabel} · ${item.kind === 'blocker' ? '阻塞' : '下一步'}] ${item.text}`),
                h('div', {className: 'muse-hairline-sub'}, item.reason)),
              h('div', {className: 'muse-hairline-actions'},
                h('button', {
                  type: 'button',
                  className: 'muse-btn-link danger',
                  'data-muse-stale-archive': item.id,
                  disabled: busy,
                  onClick: () => onMuseAct?.({action: 'project_memory_archive_stale', projectRoot: item.projectRoot, memoryId: item.id}),
                }, '划掉归档'),
                h('button', {
                  type: 'button',
                  className: 'muse-btn-link',
                  'data-muse-stale-keep': item.id,
                  disabled: busy,
                  onClick: () => onMuseAct?.({action: 'project_memory_keep_stale', projectRoot: item.projectRoot, memoryId: item.id}),
                }, '继续留着')))))
          : null));
  }

  function MuseConnectionsView({
    model,
    busy,
    connectorAuth = null,
    onStartConnectorAuth,
    googleMcp = null,
    legacyGoogleConfigured = false,
    googleMcpAuth = null,
    googleMcpBusy = false,
    onStartGoogleMcpAuth,
    onToggleGoogleMcpService,
    onDisconnectGoogleMcpAccount,
    onMuseAct,
    onOpenBrief,
    onOpenMobilePair,
    onOpenWorkspacePicker,
    renderConnectionsHost,
  }) {
    const times = [...new Set(['07:30', '08:00', '08:30', '09:00', '10:00', '12:30', '18:00', '21:00', model.digest.dailyTime])].sort();
    const deliveryModes = [
      {value: 'wechat_and_desktop', label: '桌面和微信一起提醒'},
      {value: 'desktop_only', label: '只在电脑桌面静静准备好'},
      {value: 'silent_pull', label: '保持安静，只在我想看时点开'},
    ];
    const nudgeCounts = [
      {value: '0', label: '0 次 · 完全不打扰'},
      {value: '1', label: '最多 1 次'},
      {value: '2', label: '最多 2 次'},
      {value: '3', label: '最多 3 次'},
    ];

    const macConnected = model.connectorGroups[0].items.find(row => row.id === 'mac_bridge')?.connected === true;
    const paired = model.mobile?.paired === true;
    const pairCount = model.mobile?.pairedCount || 1;
    const hostAdv = model.hostAdvanced ?? {powerGuard: {enabled: true, alwaysOnAc: false}, peers: []};
    const [peerUrlDraft, setPeerUrlDraft] = React.useState('');
    const [peerPinDraft, setPeerPinDraft] = React.useState('');
    const [peerLabelDraft, setPeerLabelDraft] = React.useState('');
    const [generatedPinInfo, setGeneratedPinInfo] = React.useState(null);
    const [peerNotice, setPeerNotice] = React.useState(null);
    const peerComposingRef = React.useRef(false);

    const handleGeneratePeerPin = async () => {
      setPeerNotice(null);
      const res = await onMuseAct?.({action: 'peer_pin_generate', rotate: true});
      if (res?.ok && res?.peerPin?.pin) {
        setGeneratedPinInfo(res.peerPin);
      } else if (res?.error) {
        setPeerNotice({tone: 'error', text: res.error});
      }
    };

    const handlePairPeer = async event => {
      event?.preventDefault?.();
      if (peerComposingRef.current) return;
      const cleanUrl = peerUrlDraft.trim();
      const cleanPin = peerPinDraft.replace(/\D/g, '').slice(0, 6);
      if (!cleanUrl || cleanPin.length !== 6) return;
      setPeerNotice(null);
      const res = await onMuseAct?.({
        action: 'peer_pair',
        baseUrl: cleanUrl,
        pin: cleanPin,
        label: peerLabelDraft.trim(),
      });
      if (res?.ok) {
        setPeerUrlDraft('');
        setPeerPinDraft('');
        setPeerLabelDraft('');
        setPeerNotice({tone: 'info', text: res.text || '已关联随身工作电脑。'});
      } else {
        setPeerNotice({tone: 'error', text: res?.error || '关联未通过，请核对地址与 6 位协同码。'});
      }
    };

    const renderHostAdvancedDisclosure = () => h('details', {
      className: 'muse-more-disclosure muse-host-advanced',
      'data-muse-host-advanced': true,
    },
      h('summary', null, '高级设置 · 电源防休眠与随身工作电脑协同'),
      h('div', {className: 'muse-host-advanced-body'},
        h('div', {className: 'muse-source-row', 'data-muse-power-always-on-row': true},
          h('div', {className: 'muse-hairline-main'},
            h('div', {className: 'muse-hairline-title'}, '常驻电脑防休眠（接电源时）'),
            h('div', {className: 'muse-hairline-sub'}, '适合常开主机；随身笔记本建议关闭以省电')),
          h('label', {className: 'muse-hairline-actions'},
            h('input', {
              type: 'checkbox',
              'aria-label': '常驻电脑防休眠（接电源时）',
              'data-muse-power-always-on-ac': true,
              checked: hostAdv.powerGuard.alwaysOnAc === true,
              disabled: busy,
              onChange: event => onMuseAct?.({action: 'power_guard_update', alwaysOnAc: event.target.checked}),
            }),
            h('span', {className: 'muse-section-note'}, hostAdv.powerGuard.alwaysOnAc ? '已开启' : '已关闭'))),
        h('div', {className: 'muse-peer-collab-block', 'data-muse-peer-collab': true},
          h('div', {className: 'muse-peer-collab-head'},
            h('div', {className: 'muse-hairline-main'},
              h('div', {className: 'muse-hairline-title'}, '随身工作电脑协同'),
              h('div', {className: 'muse-hairline-sub'}, '关联随身笔记本后，手机在主力电脑合盖离线时可无缝切至常驻电脑继续对话与跟进，唤醒重连后自动合并新增记录。')),
            h('button', {
              type: 'button',
              className: 'muse-btn-outline muse-compact-button',
              'data-muse-peer-generate-pin': true,
              disabled: busy,
              onClick: handleGeneratePeerPin,
            }, '生成本机 6 位协同码')),
          generatedPinInfo?.pin
            ? h('div', {className: 'muse-peer-pin-banner', role: 'status', 'data-muse-peer-generated-pin': generatedPinInfo.pin},
              h('span', {className: 'muse-section-note'}, '本机一次性 6 位协同码（10 分钟内有效）：'),
              h('strong', {className: 'muse-peer-pin-digits'}, `${generatedPinInfo.pin.slice(0, 3)} · ${generatedPinInfo.pin.slice(3)}`))
            : null,
          peerNotice?.text
            ? h('p', {
              className: `muse-notice-line${peerNotice.tone === 'info' ? ' info' : ''}`,
              role: peerNotice.tone === 'error' ? 'alert' : 'status',
              'data-muse-peer-notice': peerNotice.tone,
            }, peerNotice.text)
            : null,
          hostAdv.peers.length > 0
            ? h('div', {className: 'muse-peer-list', 'data-muse-peer-list': true},
              ...hostAdv.peers.map(peer => h('div', {
                key: peer.peerId,
                className: 'muse-source-row muse-peer-row',
                'data-muse-peer-row': peer.peerId,
              },
                h('div', {className: 'muse-hairline-main'},
                  h('div', {className: 'muse-conn-title-row'},
                    h('span', {className: `muse-session-dot ${peer.online ? 'is-done' : 'is-quiet'}`, 'aria-hidden': true}),
                    h('span', {className: 'muse-hairline-title'}, peer.label || peer.deviceName),
                    h('span', {className: `muse-conn-badge${peer.online ? ' is-soft' : ''}`}, peer.statusLabel)),
                  h('div', {className: 'muse-hairline-sub muse-tabular'}, [
                    peer.workspaces.length > 0 ? `工作区 ${peer.workspaces.join(' · ')}` : (peer.baseUrl || '已建立协同关联'),
                    peer.queuedOutboxCount > 0 ? `待唤醒执行 ${peer.queuedOutboxCount} 项` : null,
                  ].filter(Boolean).join(' · '))),
                h('div', {className: 'muse-hairline-actions'},
                  h('button', {
                    type: 'button',
                    className: 'muse-btn-outline muse-compact-button',
                    'data-muse-peer-probe': peer.peerId,
                    disabled: busy,
                    onClick: async () => {
                      const res = await onMuseAct?.({action: 'peer_probe', peerId: peer.peerId});
                      if (res?.text) setPeerNotice({tone: 'info', text: res.text});
                    },
                  }, '测试连通'),
                  h('button', {
                    type: 'button',
                    className: 'muse-btn-link danger',
                    'data-muse-peer-unpair': peer.peerId,
                    disabled: busy,
                    onClick: async () => {
                      const res = await onMuseAct?.({action: 'peer_unpair', peerId: peer.peerId});
                      if (res?.text) setPeerNotice({tone: 'info', text: res.text});
                    },
                  }, '解除')))))
            : null,
          h('form', {className: 'muse-peer-pair-form', onSubmit: handlePairPeer},
            h('input', {
              type: 'text',
              className: 'muse-input muse-peer-input muse-tabular',
              'aria-label': '电脑连接地址',
              'data-muse-peer-url-input': true,
              placeholder: '电脑连接地址（如 http://192.168.1.20:58471）',
              value: peerUrlDraft,
              disabled: busy,
              onChange: event => setPeerUrlDraft(event.target.value),
            }),
            h('input', {
              type: 'text',
              inputMode: 'numeric',
              maxLength: 6,
              className: 'muse-input muse-peer-pin-input muse-tabular',
              'aria-label': '6 位协同码',
              'data-muse-peer-pin-input': true,
              placeholder: '6 位协同码',
              value: peerPinDraft,
              disabled: busy,
              onChange: event => setPeerPinDraft(event.target.value.replace(/\D/g, '').slice(0, 6)),
            }),
            h('input', {
              type: 'text',
              className: 'muse-input muse-peer-label-input',
              'aria-label': '备注名称',
              'data-muse-peer-label-input': true,
              placeholder: '备注名称（选填）',
              value: peerLabelDraft,
              disabled: busy,
              onCompositionStart: () => { peerComposingRef.current = true; },
              onCompositionEnd: () => { peerComposingRef.current = false; },
              onKeyDown: event => {
                if (event.key === 'Enter' && (peerComposingRef.current || event.nativeEvent?.isComposing || event.keyCode === 229)) {
                  event.preventDefault();
                }
              },
              onChange: event => setPeerLabelDraft(event.target.value),
            }),
            h('button', {
              type: 'submit',
              className: 'muse-btn-primary muse-compact-button',
              'data-muse-peer-pair-submit': true,
              disabled: busy || !peerUrlDraft.trim() || peerPinDraft.replace(/\D/g, '').length !== 6,
            }, '关联电脑')))));
    const modeOptions = [
      {id: 'full_local', label: '已授权目录内的工作背景'},
      {id: 'curated_only', label: '工作区记忆文件'},
    ];
    const fmtRemaining = seconds => {
      const s = Math.max(0, Number(seconds) || 0);
      return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    };
    const renderAuthFeedback = row => {
      if (connectorAuth?.id !== row.id) return null;
      if (connectorAuth.phase === 'waiting' && connectorAuth.url) {
        return h('p', {className: 'muse-notice-line info', role: 'status', 'data-muse-connector-auth-waiting': row.id},
          h('span', null, `已在浏览器打开 ${connectorAuth.label} 授权（剩余 ${fmtRemaining(connectorAuth.remaining)}）· `),
          h('a', {href: connectorAuth.url, target: '_blank', rel: 'noopener noreferrer'}, '没弹出？点此打开'),
          row.id === 'google_suite'
            ? [h('span', {key: 'sep'}, ' · '), h('a', {key: 'priv', href: 'https://oxmumu3.github.io/dsh-project-companion/privacy.html', target: '_blank', rel: 'noopener noreferrer'}, '隐私与数据隔离说明')]
            : null);
      }
      if (connectorAuth.phase === 'error' && connectorAuth.message) {
        return h('p', {className: 'muse-notice-line', role: 'alert', 'data-muse-connector-auth-error': row.id}, connectorAuth.message);
      }
      return null;
    };
    const hasMcpGoogleCard = Boolean(googleMcp || typeof onStartGoogleMcpAuth === 'function');
    const mcpAccounts = Array.isArray(googleMcp?.accounts) ? googleMcp.accounts : [];
    const renderGoogleMcpCard = () => {
      if (!hasMcpGoogleCard) return null;
      const ctaLabel = googleMcpAuth?.phase === 'starting'
        ? '打开中…'
        : googleMcpAuth?.phase === 'waiting'
          ? '等待授权…'
          : mcpAccounts.length > 0
            ? '+ 添加账号'
            : '连接 Google 账号';
      return h('div', {className: 'muse-gws-card', 'data-muse-google-mcp-card': true},
        h('div', {className: 'muse-gws-head'},
          h('div', {className: 'muse-hairline-main'},
            h('div', {className: 'muse-hairline-title'}, 'Google Workspace'),
            h('p', {className: 'muse-hairline-sub'},
              h('span', null, '连接 Gmail、日历与 Drive · 多账号隔离 · 读取自动同步，写入需你确认 · '),
              h('a', {href: 'https://dot.finvo.ai/mcp-privacy.html', target: '_blank', rel: 'noopener noreferrer'}, '隐私与数据隔离说明'))),
          h('button', {
            type: 'button',
            className: mcpAccounts.length > 0 ? 'muse-btn-outline muse-compact-button' : 'muse-btn-primary muse-compact-button',
            'data-muse-google-mcp-connect': true,
            disabled: busy || googleMcpBusy || googleMcpAuth?.phase === 'starting',
            onClick: () => onStartGoogleMcpAuth?.({addAccount: mcpAccounts.length > 0}),
          }, ctaLabel)),
        mcpAccounts.length === 0 && legacyGoogleConfigured
          ? h('p', {className: 'muse-notice-line info muse-gws-legacy-note', 'data-muse-google-mcp-legacy-hint': true},
            '检测到旧版只读连接，点右上角「连接 Google 账号」即可升级到新版多账号连接。')
          : null,
        googleMcpAuth?.phase === 'waiting' && googleMcpAuth.url
          ? h('p', {className: 'muse-notice-line info', role: 'status', 'data-muse-google-mcp-waiting': true},
            h('span', null, `已在浏览器打开 Google 账号授权（剩余 ${fmtRemaining(googleMcpAuth.remaining)}）· `),
            h('a', {href: googleMcpAuth.url, target: '_blank', rel: 'noopener noreferrer'}, '没弹出？点此打开'),
            h('span', null, ' · '),
            h('a', {href: 'https://dot.finvo.ai/mcp-privacy.html', target: '_blank', rel: 'noopener noreferrer'}, '隐私与数据隔离说明'))
          : null,
        googleMcpAuth?.phase === 'error' && googleMcpAuth.message
          ? h('p', {className: 'muse-notice-line', role: 'alert', 'data-muse-google-mcp-error': true}, googleMcpAuth.message)
          : null,
        mcpAccounts.length > 0
          ? h('div', {className: 'muse-gws-accounts'},
            ...mcpAccounts.map(account => h('div', {key: account.id, className: 'muse-gws-account', 'data-muse-google-mcp-account': account.id},
              h('div', {className: 'muse-gws-account-head'},
                h('div', {className: 'muse-gws-identity'},
                  h('span', {className: 'muse-hairline-title'}, account.email),
                  account.needsReauth ? h('span', {className: 'muse-gws-badge'}, '待重新授权') : null),
                h('div', {className: 'muse-hairline-actions'},
                  h('button', {
                    type: 'button',
                    className: 'muse-btn-link',
                    'data-muse-google-mcp-reauth': account.id,
                    disabled: busy || googleMcpBusy || googleMcpAuth?.phase === 'starting',
                    onClick: () => onStartGoogleMcpAuth?.({loginHint: account.email}),
                  }, '重新授权'),
                  h('button', {
                    type: 'button',
                    className: 'muse-btn-link danger',
                    'data-muse-google-mcp-disconnect': account.id,
                    disabled: busy || googleMcpBusy,
                    onClick: () => onDisconnectGoogleMcpAccount?.(account.id),
                  }, '断开'))),
              h('div', {className: 'muse-gws-chips', role: 'group', 'aria-label': `${account.email} 可用服务`},
                ...(account.services || []).map(srv => h('button', {
                  key: srv.id,
                  type: 'button',
                  className: srv.enabled ? 'muse-chip active' : 'muse-chip',
                  'data-muse-google-mcp-service': `${account.id}:${srv.id}`,
                  'aria-pressed': srv.enabled === true,
                  disabled: busy || googleMcpBusy || !srv.granted,
                  title: srv.granted ? `${srv.label}：${srv.enabled ? '已开启' : '已关闭'}` : `未授予 ${srv.label} 权限，请点击重新授权`,
                  onClick: () => onToggleGoogleMcpService?.(account.id, srv.id, !srv.enabled),
                }, srv.label))))))
          : null);
    };

    const renderRow = row => {
      const rowAuth = connectorAuth?.id === row.id ? connectorAuth : null;
      const authLabel = rowAuth?.phase === 'starting' ? '打开中…' : rowAuth?.phase === 'waiting' ? '等待授权…' : '连接';
      const reauthLabel = rowAuth?.phase === 'starting' ? '打开中…' : rowAuth?.phase === 'waiting' ? '等待授权…' : '重新授权';
      const isNeedsReauth = row.needsReauth === true || row.readState === 'needs_authorization';
      const isTempUnavailable = !isNeedsReauth && (row.temporarilyUnavailable === true || row.readState === 'unavailable');
      const supportsOAuth = row.group === 'external_apps' && row.id !== 'wechat' && typeof onStartConnectorAuth === 'function';
      const showInlineProblem = !rowAuth && (isNeedsReauth || isTempUnavailable);

      return h('div', {key: row.id, className: 'muse-source-row', 'data-muse-connector': row.id},
        h('div', {className: 'muse-hairline-main'},
          h('div', {className: 'muse-conn-title-row'},
            h('span', {className: 'muse-hairline-title'}, row.title),
            isNeedsReauth
              ? h('span', {className: 'muse-conn-badge is-warn', 'data-muse-connector-badge': row.id}, '待重新授权')
              : isTempUnavailable
                ? h('span', {className: 'muse-conn-badge is-soft', 'data-muse-connector-badge': row.id}, '上次读取失败')
                : null),
          row.id === 'workspace_grants' && model.mountedWorkspaces.length > 0
            ? h('p', {className: 'muse-hairline-sub'}, `已授权 ${model.mountedWorkspaces.join(' · ')}`)
            : row.subtitle ? h('p', {className: 'muse-hairline-sub'}, row.subtitle) : null,
          row.boundaryNote ? h('p', {className: 'muse-hairline-sub'}, row.boundaryNote) : null,
          showInlineProblem
            ? h('p', {
              className: `muse-notice-line muse-conn-inline-note${isTempUnavailable ? ' info' : ''}`,
              role: 'status',
              'data-muse-connector-problem': row.id,
            }, isNeedsReauth
              ? '当前授权已失效或被撤销，暂时无法读取。点右侧「重新授权」重新登录即可恢复。'
              : '授权仍有效，上次读取因网络或接口波动未成功。可点右侧「重试读取」立即刷新，若持续失败可点「重新授权」。')
            : null,
          renderAuthFeedback(row),
          row.id === 'workspace_grants' ? h('div', {className: 'muse-hairline-actions muse-context-modes'},
            ...modeOptions.map(option => h('button', {
              key: option.id,
              type: 'button',
              className: model.contextMode === option.id ? 'muse-chip active' : 'muse-chip',
              'aria-pressed': model.contextMode === option.id,
              'data-muse-context-mode': option.id,
              disabled: busy || row.canToggle !== true || model.contextMode === option.id,
              onClick: () => onMuseAct?.({action: 'connector_toggle', id: row.id, contextMode: option.id}),
            }, option.label))) : null),
        isNeedsReauth && supportsOAuth
          ? h('div', {className: 'muse-hairline-actions'},
            h('button', {
              type: 'button',
              className: 'muse-btn-primary muse-compact-button',
              'data-muse-connector-reauth': row.id,
              'aria-label': `重新授权 ${row.title}`,
              disabled: busy || rowAuth?.phase === 'starting',
              onClick: () => onStartConnectorAuth(row.id, {force: true}),
            }, reauthLabel),
            row.canToggle === true
              ? h('button', {
                type: 'button',
                className: 'muse-btn-outline muse-compact-button',
                'data-muse-connector-toggle': row.id,
                'aria-label': `暂停 ${row.title}`,
                'aria-pressed': false,
                disabled: busy,
                onClick: () => onMuseAct?.({action: 'connector_toggle', id: row.id, enabled: false}),
              }, '暂停')
              : null)
          : row.group === 'external_apps' && row.connected !== true && supportsOAuth
            ? h('button', {
              type: 'button',
              className: 'muse-btn-outline muse-compact-button',
              'data-muse-connector-auth': row.id,
              'aria-label': `连接 ${row.title}`,
              disabled: busy || rowAuth?.phase === 'starting',
              onClick: () => onStartConnectorAuth(row.id),
            }, authLabel)
            : row.canToggle === true && row.group !== 'iphone_system' && row.id !== 'workspace_grants'
              ? h('div', {className: 'muse-hairline-actions'},
                isTempUnavailable
                  ? h('button', {
                    type: 'button',
                    className: 'muse-btn-outline muse-compact-button',
                    'data-muse-connector-refresh': row.id,
                    'aria-label': `重试读取 ${row.title}`,
                    disabled: busy,
                    onClick: () => onMuseAct?.({action: 'sources_refresh'}),
                  }, '重试读取')
                  : null,
                supportsOAuth
                  ? h('button', {
                    type: 'button',
                    className: 'muse-btn-link',
                    'data-muse-connector-reauth': row.id,
                    'aria-label': `重新授权 ${row.title}`,
                    disabled: busy || rowAuth?.phase === 'starting',
                    onClick: () => onStartConnectorAuth(row.id, {force: true}),
                  }, reauthLabel)
                  : null,
                h('button', {
                  type: 'button',
                  className: 'muse-btn-outline muse-compact-button',
                  'data-muse-connector-toggle': row.id,
                  'aria-label': `${row.enabled ? '暂停' : '开启'} ${row.title}`,
                  'aria-pressed': row.enabled === true,
                  disabled: busy,
                  onClick: () => onMuseAct?.({action: 'connector_toggle', id: row.id, enabled: !row.enabled}),
                }, row.enabled ? '已开启' : '已暂停'))
              : h('span', {className: 'muse-section-note'}, row.statusText || (row.enabled ? '已开启' : row.known ? '已暂停' : '在手机查看')));
    };

    return h('div', {className: 'muse-stage-narrow'},
      h('section', {className: 'muse-hero'},
        h('div', {className: 'muse-connector-heading'},
          h('span', {className: 'muse-kicker'}, '本机与设备'),
          h('span', {className: 'muse-section-note muse-session-meta'},
            h('span', {className: `muse-session-dot ${macConnected ? 'is-done' : 'is-quiet'}`, 'aria-hidden': true}),
            `${macConnected ? '本机已连' : 'Mac 未连接'} · 已开 ${model.connectorEnabledCount}/${model.connectorTotalCount} 项`)),
        h('h1', {className: 'muse-greeting'}, '连接边界'),
        h('p', {className: 'muse-subline'}, '由你选择来源，资料保存在自己的设备上。')),
      ...model.connectorGroups.map(group => h('section', {
        key: group.id, className: 'muse-section', 'data-muse-connector-group': group.id,
      },
      h('div', {className: 'muse-section-head'},
        h('h2', {className: 'muse-section-title'}, group.title),
        group.id === 'mac_base'
          ? h('button', {type: 'button', className: 'muse-btn-link', onClick: () => onOpenWorkspacePicker?.()}, '管理关注工作区')
          : null),
      group.id === 'mac_base'
        ? h('div', {className: 'muse-source-row muse-mobile-pair-row', 'data-muse-mobile-connection-row': true},
          h('div', {className: 'muse-hairline-main'},
            h('div', {className: 'muse-hairline-title'}, paired ? `已配对 ${pairCount} 台手机` : '手机尚未配对'),
            h('div', {className: 'muse-hairline-sub'}, paired
              ? `${model.mobile?.bridgeActive ? '同一 Wi-Fi：直连就绪' : '同一 Wi-Fi：准备中'} · ${model.mobile?.tailscaleUrl ? '离开 Wi-Fi：Tailscale 直连就绪' : (model.mobile?.tunnelReady ? '离开 Wi-Fi：加密隧道就绪' : '离开 Wi-Fi：加密隧道准备中')} · 系统权限在手机端管理`
              : '配对码由本机生成，支持同一 Wi-Fi 直连与离开 Wi-Fi 加密隧道。')),
          h('button', {
            type: 'button',
            className: 'muse-btn-link',
            'data-muse-conn-mobile-pair': true,
            disabled: busy,
            onClick: () => onOpenMobilePair?.(true),
          }, paired ? '添加新手机' : '配对手机')) : null,
      ...group.items
        .filter(row => !(group.id === 'external_apps' && hasMcpGoogleCard && row.id === 'google_suite'))
        .map(renderRow),
      group.id === 'mac_base' ? renderHostAdvancedDisclosure() : null,
      group.id === 'external_apps' ? renderGoogleMcpCard() : null,
      group.id === 'external_apps' && renderConnectionsHost
        ? h('details', {className: 'muse-more-disclosure'},
          h('summary', null, '管理工作区目录与微信扫码'),
          renderConnectionsHost())
        : null)),
      model.proactiveSettings ? h('section', {className: 'muse-section muse-proactive-settings', 'aria-label': '主动巡检'},
        h('div', {className: 'muse-section-head'},
          h('h2', {className: 'muse-section-title'}, '主动巡检')),
        h('div', {className: 'muse-source-row'},
          h('div', {className: 'muse-hairline-main'},
            h('div', {className: 'muse-hairline-title'}, '巡检频率'),
            h('div', {className: 'muse-hairline-sub'}, '按设定节奏轻量读取授权工作区变化。')),
          h('select', {
            className: 'muse-inline-select', 'aria-label': '巡检频率', 'data-muse-proactive-cadence': true,
            value: model.proactiveSettings.cadence, disabled: busy,
            onChange: event => onMuseAct?.({action: 'proactive_settings_update', cadence: event.target.value}),
          },
            h('option', {value: '10m'}, '每 10 分钟'),
            h('option', {value: 'twice_daily'}, '早晚各一次'),
            h('option', {value: 'off'}, '暂停主动巡检'))),
        h('div', {className: 'muse-source-row'},
          h('div', {className: 'muse-hairline-main'},
            h('div', {className: 'muse-hairline-title'}, '高把握度自动预办'),
            h('div', {className: 'muse-hairline-sub'}, '先查资料与草稿，发出前由你拍板。')),
          h('label', {className: 'muse-hairline-actions'},
            h('input', {
              type: 'checkbox', 'data-muse-proactive-prebake': true,
              checked: model.proactiveSettings.autoPrebake === true, disabled: busy,
              onChange: event => onMuseAct?.({action: 'proactive_settings_update', autoPrebake: event.target.checked}),
            }), h('span', {className: 'muse-section-note'}, model.proactiveSettings.autoPrebake ? '已开启' : '已关闭'))),
        h('div', {className: 'muse-source-row'},
          h('div', {className: 'muse-hairline-main'},
            h('div', {className: 'muse-hairline-title'}, '分寸自检与复盘'),
            model.lastDreamAt ? h('div', {className: 'muse-hairline-sub'},
              `最近复盘 ${new Date(model.lastDreamAt).toLocaleString('zh-CN', {dateStyle: 'short', timeStyle: 'short'})}`) : null),
          h('button', {
            type: 'button', className: 'muse-btn-link', disabled: busy,
            'data-muse-proactive-dream': true,
            onClick: () => onMuseAct?.({action: 'proactive_dream_run', force: true}),
          }, '现在复盘'))) : null,
      h('section', {className: 'muse-section muse-rhythm-sheet', 'data-muse-rhythm-sheet': true},
        h('div', {className: 'muse-section-head'},
          h('h2', {className: 'muse-section-title'}, '晨间整理与提醒边界'),
          h('button', {
            type: 'button',
            className: 'muse-btn-link',
            'data-muse-preview-brief': true,
            onClick: () => onOpenBrief?.(true),
          }, '预览今天的早报')),
        h('div', {className: 'muse-source-row'},
          h('div', {className: 'muse-hairline-main'},
            h('div', {className: 'muse-hairline-title'}, '每日早报时间'),
            h('div', {className: 'muse-hairline-sub'}, `${model.digest.timeZone || '本地时区'} · 每日汇总日程与在办`)),
          h('select', {
            className: 'muse-inline-select',
            'aria-label': '每日早报时间',
            'data-muse-rhythm-time': true,
            disabled: busy,
            value: model.digest.dailyTime,
            onChange: event => onMuseAct?.({action: 'rhythm_configure', dailyTime: event.target.value}),
          }, ...times.map(t => h('option', {key: t, value: t}, t)))),
        h('div', {className: 'muse-source-row'},
          h('div', {className: 'muse-hairline-main'},
            h('div', {className: 'muse-hairline-title'}, '早报呈现方式')),
          h('select', {
            className: 'muse-inline-select',
            'aria-label': '早报呈现方式',
            'data-muse-rhythm-mode': true,
            disabled: busy,
            value: model.digest.deliveryMode,
            onChange: event => onMuseAct?.({action: 'rhythm_configure', deliveryMode: event.target.value}),
          }, ...deliveryModes.map(item => h('option', {key: item.value, value: item.value}, item.label)))),
        h('div', {className: 'muse-source-row'},
          h('div', {className: 'muse-hairline-main'},
            h('div', {className: 'muse-hairline-title'}, '每日轻提醒上限')),
          h('select', {
            className: 'muse-inline-select',
            'aria-label': '每日最多提醒次数',
            disabled: busy,
            value: String(model.digest.maxDailyNudges),
            onChange: event => onMuseAct?.({action: 'rhythm_configure', maxDailyNudges: Number(event.target.value)}),
          }, ...nudgeCounts.map(item => h('option', {key: item.value, value: item.value}, item.label)))),
        h('div', {className: 'muse-source-row'},
          h('div', {className: 'muse-hairline-main'},
            h('div', {className: 'muse-hairline-title'}, '今日静默开关'),
            h('div', {className: 'muse-hairline-sub'}, model.digest.isQuietToday ? '今天保持安静，不主动打扰' : '按平时分寸轻敲提醒')),
          h('button', {
            type: 'button',
            className: 'muse-btn-link',
            'data-muse-quiet-today': true,
            disabled: busy,
            onClick: () => onMuseAct?.({action: 'rhythm_configure', quietToday: !model.digest.isQuietToday}),
          }, model.digest.isQuietToday ? '已静音 · 恢复' : '今天先别打扰我'))));
  }

  function MuseCapsule({
    draft,
    onDraft,
    mode,
    busy,
    conversationOpen,
    onToggleConversation,
    onSendChat,
    onSaveNote,
    onQueuePending,
    renderConversation,
    liveInsight,
    onMuseAct,
    onCarryInsight,
  }) {
    const composing = React.useRef(false);
    const inputRef = React.useRef(null);

    const submitting = React.useRef(false);
    const [working, setWorking] = React.useState(false);
    const [failure, setFailure] = React.useState('');
    const commit = async action => {
      const text = (draft || '').trim();
      if (!text || busy || submitting.current || !action) return;
      submitting.current = true;
      setWorking(true);
      setFailure('');
      try {
        const result = await action(text);
        if (result?.ok) onDraft?.('', draft);
        else if (action === onSendChat) setFailure(result?.error || '发送未确认，已保留草稿。');
      } catch {
        setFailure('操作未确认，已保留草稿。');
      } finally {
        submitting.current = false;
        setWorking(false);
      }
    };
    const submit = () => commit(onSendChat);
    const quickNote = () => commit(onSaveNote);
    const queueBoard = () => commit(onQueuePending);

    return h('div', {className: 'muse-capsule-dock'},
      failure && draft && !conversationOpen ? h('div', {className: 'muse-capsule-failure', role:'alert'},
        h('span', null, failure),
        h('button', {type:'button', className:'muse-btn-link', onClick:()=>onToggleConversation?.(true)}, '查看主对话')) : null,
      conversationOpen
        ? h('section', {className: 'muse-drawer-sheet', 'data-muse-conversation-sheet': true, 'aria-label': '与 Dot 对话'},
          h('header', {className: 'muse-drawer-head'},
            h('span', null, 'Dot 主对话'),
            h('button', {type: 'button', className: 'muse-btn-link', onClick: () => onToggleConversation?.(false)}, '收起')),
          h('div', {className: 'muse-drawer-body'},
            renderConversation ? renderConversation() : h('p', {style: {padding: 16}}, '正在准备对话…')))
        : null,
      conversationOpen ? null : liveInsight && !(draft || '').trim() ? h('section', {
        className: 'muse-whisper-tray', 'data-muse-live-insight': liveInsight.id, 'aria-label': '参谋轻提醒',
      },
      h('div', {className: 'muse-whisper-copy'},
        h('div', {className: 'muse-whisper-label'},
          h('span', {className: 'muse-session-dot is-prebake', 'aria-hidden': true}),
          h('span', null, liveInsight.title || '参谋轻提醒')),
        h('p', null, liveInsight.eyebrow || liveInsight.prompt)),
      h('button', {
        type: 'button', className: 'muse-btn-link muse-whisper-carry', disabled: busy,
        'data-muse-insight-carry': liveInsight.id,
        onClick: async () => {
          const result = await onMuseAct?.({action: 'proactive_insight_act', id: liveInsight.id, operation: 'mark_read'});
          if (result?.ok) onCarryInsight?.(liveInsight.prompt);
        },
      }, '主对话 →'),
      h('button', {
        type: 'button', className: 'muse-btn-link muse-dismiss', disabled: busy,
        'aria-label': '忽略这条轻提醒', 'data-muse-insight-dismiss': liveInsight.id,
        onClick: () => onMuseAct?.({action: 'proactive_insight_act', id: liveInsight.id, operation: 'dismiss'}),
      }, '×')) : h('div', {className: 'muse-capsule', 'data-muse-capsule': true},
        h('input', {
          ref: inputRef,
          type: 'text',
          className: 'muse-capsule-input',
          'data-muse-capsule-input': true,
          value: draft || '',
          placeholder: '跟 Dot 说一句…',
          'aria-label': '发送到 Dot 主对话', disabled: working, maxLength: 4000,
          onChange: event => { setFailure(''); onDraft?.(event.target.value); },
          onCompositionStart: () => { composing.current = true; },
          onCompositionEnd: () => { composing.current = false; },
          onKeyDown: event => {
            if (event.key === 'Enter' && !event.shiftKey) {
              if (composing.current || event.nativeEvent?.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              void submit();
            }
          },
        }),
        (draft || '').trim()
          ? [
            h('button', {
              key: 'note',
              type: 'button',
              className: 'muse-btn-link',
              disabled: busy,
              onClick: () => void quickNote(),
            }, '记进记忆'),
            mode === 'synergy'
              ? h('button', {
                key: 'board',
                type: 'button',
                className: 'muse-btn-link',
                'data-muse-queue-pending': true,
                disabled: busy,
                onClick: () => void queueBoard(),
              }, '入看板')
              : null,
            h('button', {
              key: 'send',
              type: 'button',
              className: 'muse-capsule-send',
              'data-muse-capsule-send': true,
              'aria-label': '发送到 Dot 主对话',
              disabled: busy || working || !(draft || '').trim(),
              onClick: () => void submit(),
            }, working ? '发送中…' : '发给 Dot'),
          ]
          : h('button', {
            type: 'button',
            className: 'muse-capsule-toggle',
            'data-muse-capsule-toggle': true,
            onClick: () => onToggleConversation?.(!conversationOpen),
          }, conversationOpen ? '收起对话' : '主对话 →')));
  }

  function MuseWorkbench({
    model,
    tab = 'today',
    onTab,
    busy = false,
    feedback = null,
    undoBanner = null,
    onDismissUndo,
    onAction,
    onSaveDraft,
    onMuseAct,
    onPinFocus,
    onAsk,
    onOpenProject,
    onOpenSession,
    onOpenWorkspacePicker,
    onOpenSettings,
    threadCache,
    capsuleDraft = '',
    onCapsuleDraft,
    conversationOpen = false,
    onToggleConversation,
    onSendChat,
    onCarryInsight,
    renderConversation,
    renderConnectionsHost,
    briefOpen = false,
    onBriefOpen,
    mobilePairOpen = false,
    mobilePairData = null,
    mobilePairLoading = false,
    onOpenMobilePair,
    onRotateMobilePair,
    workspaceOnboarding = null,
    mobileHeroDismissed = false,
    onDismissMobileHero,
    contextHintDismissed = false,
    onDismissContextHint,
    connectorAuth = null,
    onStartConnectorAuth,
    googleMcp = null,
    legacyGoogleConfigured = false,
    googleMcpAuth = null,
    googleMcpBusy = false,
    onStartGoogleMcpAuth,
    onToggleGoogleMcpService,
    onDisconnectGoogleMcpAccount,
  }) {
    const scrollRef = React.useRef(null);
    const {threads, threadModel} = useThreadState(model, threadCache, conversationOpen, onToggleConversation);
    const {expandedId} = threads;
    const [prebakeDetailId, setPrebakeDetailId] = React.useState(null);
    const [microCardDetailId, setMicroCardDetailId] = React.useState(null);
    const prebakeDetail = model.carouselCards.find(item => item.id === prebakeDetailId && item.status === 'prebake');
    const microCardDetail = (model.microCards || []).find(item => item.id === microCardDetailId);
    const selectSession = id => {
      if (model.carouselCards.some(item => item.id === id && item.status === 'prebake')) setPrebakeDetailId(id);
      else if (onTab && model.carouselCards.some(item => item.id === id)) {
        threads.setExpandedId(id);
        onTab('threads');
      } else onOpenSession?.(id);
    };
    React.useEffect(() => {
      if (scrollRef.current && !(tab === 'threads' && expandedId)) scrollRef.current.scrollTop = 0;
    }, [tab]);

    return h('div', {className: 'pc_dot_muse', 'data-muse-root': true, 'data-muse-tab-active': tab},
      h(MuseTopbar, {
        tab,
        onTab,
        model,
        onOpenSettings,
        onOpenBrief: onBriefOpen,
        onOpenMobilePair,
      }),
      undoBanner && tab !== 'memory'
        ? h('div', {className: 'muse-undo-region'},
          h('div', {className: tab === 'today' ? 'muse-stage' : 'muse-stage-narrow'},
            h(MuseUndoBar, {undoBanner, onMuseAct, onDismissUndo})))
        : null,
      h('main', {ref: scrollRef, className: 'muse-scroll', 'data-muse-scroll': true},
        feedback
          ? h('div', {className: `${tab === 'today' ? 'muse-stage' : 'muse-stage-narrow'} muse-notice-line ${feedback.kind === 'error' ? '' : 'info'}`, role: 'status'},
            h('span', null, feedback.text),
            feedback.actionLabel && typeof feedback.onAction === 'function'
              ? h('button', {type: 'button', className: 'muse-btn-link', onClick: () => feedback.onAction()}, feedback.actionLabel)
              : null)
          : null,
        tab === 'today'
          ? h(MuseTodayView, {
            model,
            busy,
            onAction,
            onSaveDraft,
            onPinFocus,
            onAsk,
            onCarryPrompt: onCarryInsight,
            onOpenProject,
            onOpenSession,
            onViewDetails: selectSession,
            onOpenMicroCard: id => setMicroCardDetailId(id),
            onMuseAct,
            onOpenWorkspacePicker,
            onOpenTab: onTab,
            onOpenMobilePair,
            workspaceOnboarding,
            mobileHeroDismissed,
            onDismissMobileHero,
            contextHintDismissed,
            onDismissContextHint,
          })
          : tab === 'threads'
            ? h(MuseThreadsView, {model:threadModel, busy, onMuseAct, onOpenSession, threads,
              onAsk: onAsk && (prompt => { setExpandedId(null); onAsk(prompt); })})
            : tab === 'memory'
              ? h(MuseMemoryView, {
                model,
                busy,
                undoBanner,
                onMuseAct,
                onDismissUndo,
                onAsk,
              })
              : h(MuseConnectionsView, {
                model,
                busy,
                connectorAuth,
                onStartConnectorAuth,
                googleMcp,
                legacyGoogleConfigured,
                googleMcpAuth,
                googleMcpBusy,
                onStartGoogleMcpAuth,
                onToggleGoogleMcpService,
                onDisconnectGoogleMcpAccount,
                onMuseAct,
                onOpenBrief: onBriefOpen,
                onOpenMobilePair,
                onOpenWorkspacePicker,
                renderConnectionsHost,
              }),
        h(MuseColophonFooter, {tab})),
      tab === 'threads' && expandedId ? null : h(MuseCapsule, {
        draft: capsuleDraft,
        onDraft: onCapsuleDraft,
        mode: model.mode,
        busy,
        conversationOpen,
        onToggleConversation,
        onSendChat,
        liveInsight: model.liveInsight,
        onMuseAct,
        onCarryInsight: onCarryInsight ?? onAsk,
        onSaveNote: text => onMuseAct?.({action: 'profile_add_note', text, category: 'note', source: 'desktop'}),
        onQueuePending: text => onMuseAct?.({action: 'superagent_pending', text, title: text.slice(0, 48)}),
        renderConversation,
      }),
      prebakeDetail ? h(PrebakeDetail, {
        key: prebakeDetail.id, session: prebakeDetail, busy, onMuseAct, onOpenSession,
        onClose: () => setPrebakeDetailId(null),
      }) : null,
      microCardDetail ? h(MuseMicroCardDialog, {
        key: microCardDetail.id, card: microCardDetail, busy, onMuseAct, onAsk,
        onClose: () => setMicroCardDetailId(null),
      }) : null,
      h(MuseBriefDialog, {
        open: briefOpen,
        model,
        onClose: () => onBriefOpen?.(false),
        onAsk,
      }),
      h(MuseMobilePairDialog, {
        open: mobilePairOpen,
        pair: mobilePairData,
        loading: mobilePairLoading,
        busy,
        onClose: () => onOpenMobilePair?.(false),
        onRotate: () => onRotateMobilePair?.(),
      }));
  }

  return {
    MuseWorkbench,
    MuseTopbar,
    MuseTodayView,
    MuseThreadsView,
    MuseMemoryView,
    MuseConnectionsView,
    MuseCapsule,
    MuseBriefDialog,
    MuseMobilePairDialog,
  };
}
