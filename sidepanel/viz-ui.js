// 확정된 응답의 슬라이드 캐러셀·크게 보기와 다이어그램 SVG/PNG 저장. 순수 함수는 viz-parse.js에 있다.
// 다이어그램 렌더·소독은 sidepanel.js의 Mermaid 위젯이 맡는다(여기서는 다시 그리지 않는다).
(function (global) {
  const PNG_MAX_SIDE = 8192;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  // sidepanel.js가 init()으로 넣는다
  let deps = { renderMarkdown: null, toast: () => {}, keepBottom: () => {} };
  const init = (next) => { deps = { ...deps, ...next }; };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(label, onClick, { className = '', title = '' } = {}) {
    const b = el('button', className, label);
    b.type = 'button';
    if (title) { b.title = title; b.setAttribute('aria-label', title); }
    b.addEventListener('click', () => onClick(b));
    return b;
  }

  // ---- 슬라이드 ----
  function markdownBox(markdown, className) {
    const box = el('div', className);
    box.innerHTML = deps.renderMarkdown(markdown); // renderMarkdown이 DOMPurify로 소독한다
    return box;
  }

  function buildCarousel(slides) {
    const root = el('div', 'viz-slides');
    root.tabIndex = 0;
    root.setAttribute('role', 'region');
    root.setAttribute('aria-roledescription', 'carousel');
    root.setAttribute('aria-label', t('슬라이드'));
    const stage = el('div', 'viz-slide-stage');
    const pages = slides.map((markdown, i) => {
      const page = markdownBox(markdown, 'viz-slide markdown-body');
      page.setAttribute('role', 'group');
      page.setAttribute('aria-roledescription', 'slide');
      page.setAttribute('aria-label', `${i + 1} / ${slides.length}`);
      page.hidden = i !== 0;
      stage.appendChild(page);
      return page;
    });
    let index = 0;
    const count = el('span', 'viz-slide-count');
    count.setAttribute('aria-live', 'polite');
    const prev = button('‹', () => show(index - 1), { title: t('이전 슬라이드') });
    const next = button('›', () => show(index + 1), { title: t('다음 슬라이드') });
    const expand = button(t('⤢ 크게 보기'), (b) => openSlides(root, b), { className: 'viz-slide-expand' });
    function show(i) {
      index = Math.max(0, Math.min(pages.length - 1, i));
      pages.forEach((page, n) => { page.hidden = n !== index; });
      count.textContent = `${index + 1} / ${pages.length}`;
      prev.disabled = index === 0;
      next.disabled = index === pages.length - 1;
      stage.scrollTop = 0;
      if (root.isConnected) deps.keepBottom();
    }
    root.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      e.preventDefault();
      show(index + (e.key === 'ArrowLeft' ? -1 : 1));
    });
    const nav = el('div', 'viz-slide-nav');
    nav.append(prev, count, next, expand);
    root.append(stage, nav);
    count.textContent = `1 / ${pages.length}`;
    prev.disabled = true;
    return root;
  }

  /**
   * <!-- slides --> 구간을 캐러셀로 바꾼다. 텍스트 요소(.text-block 또는 메시지 본문)와 dataset.raw는 그대로 둔다
   * (재파싱 생략 조건). 장 안의 mermaid 펜스는 이어서 부르는 enhanceCodeBlocks가 기존 위젯으로 그린다.
   */
  function splitSlides(container) {
    const textEls = container.matches('[data-raw]')
      ? [container]
      : [...container.querySelectorAll(':scope > .text-block[data-raw]')];
    for (const textEl of textEls) {
      if (textEl.dataset.finalized) continue;
      textEl.dataset.finalized = '1';
      const parsed = VizParse.parseSlides(textEl.dataset.raw);
      if (!parsed) continue;
      const nodes = [];
      if (parsed.before.trim()) nodes.push(markdownBox(parsed.before, 'viz-text'));
      nodes.push(buildCarousel(parsed.slides));
      if (parsed.after.trim()) nodes.push(markdownBox(parsed.after, 'viz-text'));
      // 도구 결과 다이어그램(addBotMessage의 diagrams)은 본문 뒤에 그대로 둔다
      const extra = textEl.querySelectorAll(':scope > .mermaid-block[data-tool-diagram]');
      textEl.replaceChildren(...nodes, ...extra);
    }
  }

  // ---- 슬라이드 크게 보기 ----
  // <dialog>는 top layer라 확대 모달·토스트를 가리므로 쓰지 않는다. 확대 모달(z-index 1000) 아래의 고정 전체 화면이다.
  let openView = null;

  /** 캐러셀 자체를 옮겼다가 닫을 때 되돌린다(현재 쪽과 그린 다이어그램이 그대로 유지된다). */
  function openSlides(carousel, opener) {
    closeSlides();
    const overlay = el('div', 'viz-overlay');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', t('슬라이드 크게 보기'));
    const panel = el('div', 'viz-overlay-panel');
    const bar = el('div', 'viz-overlay-bar');
    bar.append(button('×', () => closeSlides(), { title: t('닫기') }));
    const placeholder = el('div', 'viz-slides-placeholder');
    placeholder.style.height = `${carousel.offsetHeight}px`;
    carousel.replaceWith(placeholder);
    panel.append(bar, carousel);
    overlay.appendChild(panel);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeSlides(); }); // 배경 클릭
    document.body.appendChild(overlay);
    openView = { overlay, carousel, placeholder, opener };
    carousel.focus();
  }

  /** 열려 있으면 닫고 true. */
  function closeSlides() {
    if (!openView) return false;
    const { overlay, carousel, placeholder, opener } = openView;
    openView = null;
    if (placeholder.isConnected) placeholder.replaceWith(carousel); // 그 사이 화면을 다시 그렸으면 버린다
    overlay.remove();
    if (opener?.isConnected) opener.focus();
    return true;
  }

  // ---- 저장 ----
  function svgSize(svg) {
    const [x, y, w, h] = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    if (w > 0 && h > 0) return { x, y, w, h };
    const rect = svg.getBoundingClientRect();
    return { x: 0, y: 0, w: rect.width || 300, h: rect.height || 150 };
  }

  function serialize(svg, background) {
    const { x, y, w, h } = svgSize(svg);
    const copy = svg.cloneNode(true);
    copy.style.maxWidth = '';
    copy.setAttribute('xmlns', SVG_NS);
    copy.setAttribute('width', String(w));
    copy.setAttribute('height', String(h));
    const rect = document.createElementNS(SVG_NS, 'rect');
    for (const [k, v] of Object.entries({ x, y, width: w, height: h })) rect.setAttribute(k, String(v));
    rect.setAttribute('style', `fill:${background};stroke:none`); // SVG 안의 rect 스타일보다 우선
    copy.insertBefore(rect, copy.firstChild);
    return { markup: new XMLSerializer().serializeToString(copy), w, h };
  }

  function fileName(format, date = new Date()) {
    const p = (n) => String(n).padStart(2, '0');
    return `diagram-${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}.${format}`;
  }

  function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = el('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  async function toPng(svg, background) {
    const { markup, w, h } = serialize(svg, background);
    const scale = Math.min(2, PNG_MAX_SIDE / Math.max(w, h));
    const img = new Image();
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
    await img.decode();
    const canvas = el('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('png encode failed');
    return { blob, scale };
  }

  /** 화면에 그려진(소독된) SVG를 그대로 저장한다. format: 'svg'|'png' */
  async function saveDiagram(svg, format, background = '#ffffff') {
    if (!svg) return;
    try {
      const name = fileName(format);
      if (format === 'svg') {
        download(new Blob([serialize(svg, background).markup], { type: 'image/svg+xml' }), name);
        return;
      }
      const { blob, scale } = await toPng(svg, background);
      download(blob, name);
      if (scale < 0.5) deps.toast(t('그림이 너무 길어 PNG 글자가 작습니다. SVG로 저장하세요.'));
    } catch (e) {
      console.warn('다이어그램 저장 실패:', e.message);
      deps.toast(t('저장에 실패했습니다.'));
    }
  }

  global.VizUI = { init, splitSlides, closeSlides, saveDiagram };
})(window);
