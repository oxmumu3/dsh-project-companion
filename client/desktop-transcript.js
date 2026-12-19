// A compact, read-only projection of the retained session. The host owns
// composition, command/approval controls and the full transcript.
export function visibleTurns(entries) {
  const rows = [];
  for (const entry of entries ?? []) {
    if (entry?.type !== 'event') continue;
    const {type, data, seq} = entry.event ?? {};
    const human = type === 'user/message' && data?.source?.kind === 'user';
    if (!human && type !== 'assistant/message') continue;
    const blocks = human ? data?.content : data?.message?.content;
    const text = Array.isArray(blocks) ? blocks.filter(b=>b?.type==='text' && typeof b.text==='string').map(b=>b.text).join('').trim() : '';
    if (text) rows.push({id:seq, human, text});
  }
  return rows.slice(-16);
}

export function desktopTranscript(React, sessions, fallback) {
  const h = React.createElement;
  function History({source, sessionId, useSession}) {
    const state = useSession(s=>s);
    const latest = React.useRef(null);
    const follow = React.useRef(true);
    const snapshot = React.useSyncExternalStore(
      React.useCallback(fn=>source.subscribe(fn),[source]),
      React.useCallback(()=>source.getSnapshot(),[source]));
    const rows = React.useMemo(()=>visibleTurns(snapshot?.entries),[snapshot]);
    React.useLayoutEffect(()=>{
      const box=latest.current;
      if(box && follow.current) box.scrollTop=box.scrollHeight;
    },[rows,state.running]);
    if (sessions.binding(sessionId)?.eventSource!==source) return null;
    return h('section',{className:'dot-session-log',ref:latest,role:'log','aria-label':'最近对话',
      onScroll:e=>{const el=e.currentTarget;follow.current=el.scrollHeight-el.scrollTop-el.clientHeight<56;}},
      ...rows.map(row=>h('div',{key:row.id,className:row.human?'dot-question':'dot-answer'},h('small',null,row.human?'你':'Dot'),h('p',null,row.text))),
      state.running || state.awaitingFirstTurn ? h('small',null,'正在回复…') : !rows.length ? h('small',null,'在这里开始和 Dot 对话。') : null);
  }
  return function Transcript(props) {
    const id=props.sessionId;
    const binding=id && sessions.binding?.(id);
    const source=binding?.sessionId===id && binding?.eventSource;
    if (!source?.getSnapshot || !source?.subscribe || !props.useSession) return h(fallback,props);
    return h(History,{...props,key:id,source});
  };
}
