(() => {
  // Rendered-motion probe. One expression; evaluates to a JSON string.
  // Trigger the interaction in the same eval call, then run this, so short transitions are still
  // running: agent-browser eval "el.classList.add('open'); window.__motion()".
  // Side effects: pauses every animation (so a filmstrip can follow) and installs
  //   window.__seek(pct)  seek all animations to pct (0-1) of delay + one iteration, still paused;
  //   window.__play()     resume them.
  // Flags (see references/review-rendered.md):
  //   layout       animates a property that triggers layout (width, height, top, margin...).
  //   moves        animates transform, translate, scale, rotate, filter or a layout property.
  //   reducedMotionSurvivors  animations that move while prefers-reduced-motion: reduce matches.
  // Covers CSS transitions, CSS animations and WAAPI. JS/rAF animation (GSAP, Framer's
  // non-WAAPI paths) never appears in getAnimations(); record video for those.
  const LAYOUT = /^(width|height|min-?width|min-?height|max-?width|max-?height|top|right|bottom|left|inset|margin|padding|border-?width|font-?size|line-?height|letter-?spacing|flex|grid|gap)/i;
  const MOVE = /^(transform|translate|scale|rotate|filter|offset)/i;
  const kebab = p => p.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
  const name = e => !e ? null : e.tagName.toLowerCase()+(e.id?'#'+e.id:'')+(typeof e.className==='string'&&e.className?'.'+e.className.trim().split(/\s+/).slice(0,2).join('.'):'');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const anims = document.getAnimations();
  const list = anims.map(a => {
    const eff = a.effect, t = eff?.getComputedTiming?.() ?? {}, kf = eff?.getKeyframes?.() ?? [];
    const props = [...new Set(kf.flatMap(k => Object.keys(k).filter(p => !['offset','computedOffset','easing','composite'].includes(p)).map(kebab)))];
    if (a.transitionProperty && !props.includes(a.transitionProperty)) props.push(a.transitionProperty);
    const timingEasing = eff?.getTiming?.().easing ?? 'linear', kfEasing = kf.find(k => k.easing && k.easing !== 'linear')?.easing;
    const layout = props.some(p => LAYOUT.test(p)), moves = layout || props.some(p => MOVE.test(p));
    a.pause();
    return {
      type: a.constructor.name, name: a.animationName || a.transitionProperty || a.id || null,
      target: name(eff?.target), pseudo: eff?.pseudoElement || undefined,
      duration: t.duration, delay: t.delay, iterations: t.iterations, direction: t.direction, fill: t.fill,
      easing: timingEasing !== 'linear' ? timingEasing : (kfEasing || 'linear'),
      props, layout, moves, playState: a.playState, currentTime: a.currentTime,
    };
  });
  window.__seek = pct => document.getAnimations().forEach(a => { const t = a.effect.getComputedTiming();
    a.pause(); a.currentTime = (t.delay || 0) + (Number.isFinite(t.duration) ? t.duration : 0) * pct; });
  window.__play = () => document.getAnimations().forEach(a => a.play());
  return JSON.stringify({
    reducedMotion: reduced, count: list.length, animations: list,
    layoutAnimations: list.filter(x => x.layout).map(x => `${x.target} ${x.props.join(',')}`),
    reducedMotionSurvivors: reduced ? list.filter(x => x.moves && x.duration > 0).map(x => `${x.target} ${x.props.join(',')}`) : null,
  });
})()
