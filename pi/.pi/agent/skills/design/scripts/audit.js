(() => {
  // Rendered-UI audit. One expression; evaluates to a JSON string.
  // Run: agent-browser eval --stdin < audit.js, or wrap as `window.__audit = () => <this file>;`
  // in an --init-script file and call `eval "window.__audit()"`. See references/review-rendered.md.
  //
  // Standards (a failure here is a measured defect):
  //   contrast      WCAG 1.4.3: 4.5:1, or 3:1 for large text (>=24px, or >=18.66px at weight >=700).
  //   TAP<24+crowded WCAG 2.5.8: targets under 24x24 CSS px fail unless a 24px circle on the
  //                 target's center clears every other target (the spacing exception).
  //   CLIPPED       Text cut by overflow hidden/clip with no ellipsis or line-clamp. hScroll: page
  //                 wider than the viewport (WCAG 1.4.10 at 320px).
  // Heuristics (advisory; report, never block on them alone):
  //   font<12px, body<14px (text over 80 chars), thin-weight (<300 under 24px),
  //   line-height outside 1.3-2.0 (3+ lines), measure outside 30-80 characters per line (3+ lines),
  //   grid.on4 (share of spacing values on a 4px grid), distinct (token counts per property),
  //   nearMissLefts (left edges 0.5-3px apart), tapUnder44 (Apple HIG / Material 44-48px).
  // contrast-NEEDS-PIXEL-SAMPLING: text over a background image or gradient. The script cannot
  //   know the pixels; sample the screenshot or use the axe `incomplete` list.
  const px = v => parseFloat(v) || 0, bump = (o,k) => (o[k] = (o[k]||0)+1);
  const cx = Object.assign(document.createElement('canvas'), {width:1,height:1}).getContext('2d',{willReadFrequently:true});
  const rgba = c => { cx.clearRect(0,0,1,1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0,0,1,1);
    const d = cx.getImageData(0,0,1,1).data; return {r:d[0],g:d[1],b:d[2],a:d[3]/255}; };
  const over = (f,b) => ({r:f.r*f.a+b.r*(1-f.a), g:f.g*f.a+b.g*(1-f.a), b:f.b*f.a+b.b*(1-f.a), a:1});
  const lin = v => (v/=255) <= 0.03928 ? v/12.92 : ((v+0.055)/1.055)**2.4;
  const Lum = c => 0.2126*lin(c.r)+0.7152*lin(c.g)+0.0722*lin(c.b);
  const ratio = (a,b) => { const x=Lum(a), y=Lum(b); return (Math.max(x,y)+0.05)/(Math.min(x,y)+0.05); };
  // The canvas behind a transparent page follows color-scheme (white in light, dark in dark).
  const probe = document.documentElement.appendChild(Object.assign(document.createElement('div'), {style:'background:Canvas;position:absolute'}));
  const canvasBg = rgba(getComputedStyle(probe).backgroundColor); probe.remove();
  const bgOf = el => { const layers=[]; let image=false;
    for (let e=el; e; e=e.parentElement) { const s=getComputedStyle(e);
      if (s.backgroundImage!=='none') image=true;
      const c=rgba(s.backgroundColor); if (c.a>0) layers.push(c); if (c.a>=0.999) break; }
    let base={...canvasBg,a:1}; for (const c of layers.reverse()) base=over(c,base);
    return {color:base,image}; };
  const name = e => e.tagName.toLowerCase()+(e.id?'#'+e.id:'')+(typeof e.className==='string'&&e.className?'.'+e.className.trim().split(/\s+/).slice(0,2).join('.'):'');
  const vis = e => { const r=e.getBoundingClientRect(), s=getComputedStyle(e);
    return r.width>0&&r.height>0&&s.visibility==='visible'&&s.display!=='none'&&+s.opacity>0; };
  const all = [...document.body.querySelectorAll('*')].filter(e => !/^(script|style|noscript)$/i.test(e.tagName) && vis(e));
  const mq = q => matchMedia(q).matches;
  const R = {vp:[innerWidth,innerHeight,devicePixelRatio], media:{dark:mq('(prefers-color-scheme: dark)'), reducedMotion:mq('(prefers-reduced-motion: reduce)')}, issues:[], hist:{size:{},weight:{},lhRatio:{},family:{},color:{},bg:{},radius:{},shadow:{},spacing:{}}, lefts:{}};
  const issue = (type,e,x) => R.issues.length<300 && R.issues.push({type, el:name(e), ...x});
  for (const e of all) {
    const s=getComputedStyle(e), r=e.getBoundingClientRect();
    if (px(s.borderTopLeftRadius)) bump(R.hist.radius, s.borderTopLeftRadius);
    if (s.boxShadow!=='none') bump(R.hist.shadow, s.boxShadow);
    if (rgba(s.backgroundColor).a>0) bump(R.hist.bg, s.backgroundColor);
    for (const p of ['marginTop','marginBottom','marginLeft','paddingTop','paddingBottom','paddingLeft','paddingRight','rowGap','columnGap']) { const v=px(s[p]); if (v>0) bump(R.hist.spacing, +v.toFixed(1)); }
    if (e.clientWidth>0 && /\S/.test(e.innerText||'')) {
      const cX=/hidden|clip/.test(s.overflowX)&&e.scrollWidth>e.clientWidth+1, cY=/hidden|clip/.test(s.overflowY)&&e.scrollHeight>e.clientHeight+1;
      if (cX||cY) issue(s.textOverflow==='ellipsis'||s.getPropertyValue('-webkit-line-clamp')!=='none'?'truncated(intentional?)':'CLIPPED', e, {sw:e.scrollWidth,cw:e.clientWidth});
    }
    if (s.transitionProperty.split(',').map(x=>x.trim()).includes('all') && px(s.transitionDuration)>0) issue('transition-all',e,{dur:s.transitionDuration});
    if (![...e.childNodes].some(n => n.nodeType===3 && n.nodeValue.trim())) continue;
    const fs=px(s.fontSize), fw=+s.fontWeight||400, lh=s.lineHeight==='normal'?fs*1.2:px(s.lineHeight);
    bump(R.hist.size,fs); bump(R.hist.weight,fw); bump(R.hist.lhRatio,+(lh/fs).toFixed(2)); bump(R.hist.family,s.fontFamily.split(',')[0].trim()); bump(R.hist.color,s.color);
    bump(R.lefts, Math.round(r.left*2)/2);
    const txt=e.innerText.trim(), lines=Math.max(1,Math.round(r.height/lh)), cpl=txt.length/lines;
    if (fs<12) issue('font<12px',e,{fs}); else if (fs<14&&txt.length>80) issue('body<14px',e,{fs});
    if (fw<300&&fs<24) issue('thin-weight',e,{fw,fs});
    if (lines>=3&&(lh/fs<1.3||lh/fs>2)) issue('line-height',e,{ratio:+(lh/fs).toFixed(2)});
    if (lines>=3&&(cpl>80||cpl<30)) issue('measure',e,{cpl:Math.round(cpl)});
    const {color:bg,image}=bgOf(e), fg=over(rgba(s.color),bg), large=fs>=24||(fs>=18.66&&fw>=700), need=large?3:4.5, cr=ratio(fg,bg);
    if (image) issue('contrast-NEEDS-PIXEL-SAMPLING',e,{}); else if (cr<need) issue('contrast',e,{cr:+cr.toFixed(2),need,color:s.color});
  }
  const T=[...document.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=checkbox],[tabindex]:not([tabindex="-1"])')].filter(vis).map(e=>({e,r:e.getBoundingClientRect(),inline:getComputedStyle(e).display==='inline'}));
  const sm=t=>t.r.width<24||t.r.height<24, cen=r=>[r.left+r.width/2,r.top+r.height/2];
  const dRect=([x,y],r)=>Math.hypot(Math.max(r.left-x,0,x-r.right),Math.max(r.top-y,0,y-r.bottom));
  for (const a of T.filter(t=>!t.inline&&sm(t))) { const ca=cen(a.r);
    const clash=T.some(b=>b!==a&&!a.e.contains(b.e)&&!b.e.contains(a.e)&&(sm(b)?Math.hypot(ca[0]-cen(b.r)[0],ca[1]-cen(b.r)[1])<24:dRect(ca,b.r)<12));
    issue(clash?'TAP<24+crowded(2.5.8 FAIL)':'tap<24,spacing-exception-ok',a.e,{w:Math.round(a.r.width),h:Math.round(a.r.height)}); }
  R.tapUnder44 = T.filter(t=>!t.inline&&(t.r.width<44||t.r.height<44)).length+'/'+T.length;
  R.hScroll = document.documentElement.scrollWidth > innerWidth+1;
  // Outermost elements past the right edge: the ones to fix for hScroll.
  if (R.hScroll) { const wide=all.filter(e=>e.getBoundingClientRect().right>innerWidth+1);
    R.overflowers=wide.filter(e=>!wide.some(o=>o!==e&&o.contains(e))).slice(0,10).map(e=>({el:name(e),right:Math.round(e.getBoundingClientRect().right)})); }
  const sp=R.hist.spacing, tot=Object.values(sp).reduce((a,b)=>a+b,0)||1;
  const on=(m)=>Object.entries(sp).reduce((a,[k,n])=>a+((+k)%m<0.01?n:0),0)/tot;
  R.grid={on4:+on(4).toFixed(2),offGrid:Object.entries(sp).filter(([k])=>(+k)%4>0.01).sort((a,b)=>b[1]-a[1]).slice(0,10)};
  R.distinct=Object.fromEntries(Object.entries(R.hist).map(([k,v])=>[k,Object.keys(v).length]));
  const L=Object.keys(R.lefts).map(Number).sort((a,b)=>a-b); R.nearMissLefts=L.slice(1).map((x,i)=>[L[i],x]).filter(([a,b])=>b-a>0&&b-a<=3);
  delete R.hist; delete R.lefts;
  return JSON.stringify(R);
})()
