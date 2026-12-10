/**
 * Native top-layer <dialog> primitive adopted from oxmumu3/dsh-ui (MIT).
 * Replaces private host @deepseek-ai/dsh-client-ui-primitives Modal import.
 */
export function createDshDialog(React) {
  const h = React.createElement;
  return function DshDialog({
    open = false,
    title = 'DSH Dot',
    closeLabel = '关闭',
    headless = false,
    className = '',
    onClose,
    children,
  }) {
    const ref = React.useRef(null);

    React.useEffect(() => {
      const node = ref.current;
      if (!node) return;
      if (open && !node.open) {
        if (typeof node.showModal === 'function') node.showModal();
        else if (typeof node.setAttribute === 'function') node.setAttribute('open', '');
      } else if (!open && node.open) {
        if (typeof node.close === 'function') node.close();
        else if (typeof node.removeAttribute === 'function') node.removeAttribute('open');
      }
    }, [open]);

    const mergedClass = ['dui-dialog', className].filter(Boolean).join(' ');

    return h(
      'dialog',
      {
        ref,
        className: mergedClass,
        open: open ? true : undefined,
        'aria-modal': 'true',
        'aria-label': title,
        onCancel: (event) => {
          event?.preventDefault?.();
          onClose?.();
        },
        onClick: (event) => {
          if (event?.target === ref.current) onClose?.();
        },
      },
      headless
        ? null
        : h(
            'div',
            { className: 'dui-dialog-head' },
            h('h3', { className: 'dui-dialog-title' }, title),
            h(
              'button',
              {
                type: 'button',
                className: 'dui-dialog-close',
                'aria-label': closeLabel,
                onClick: () => onClose?.(),
              },
              closeLabel
            )
          ),
      children
    );
  };
}
