const els = {
  search: document.getElementById('line-search'), line: document.getElementById('line-select'),
  direction: document.getElementById('direction-select'), rows: document.getElementById('rows'),
  heading: document.getElementById('route-heading'), palette: document.getElementById('station-palette'),
  progress: document.getElementById('progress-value'), bar: document.getElementById('progress-bar'),
  export: document.getElementById('export-button'), clear: document.getElementById('clear-button'), toast: document.getElementById('toast')
};
const state = { routes: [], filteredLines: [], route: null, answers: {} };

function escapeHtml(value) { return String(value ?? '').replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c])); }
function routeKey(route) { return `fare-v1:${route.amap_line_id}`; }
function loadAnswers(route) {
  try {
    return JSON.parse(localStorage.getItem(routeKey(route)) || '{}') || {};
  } catch (error) {
    // localStorage 被污染时清掉坏数据重新开始，不能让整页打不开。
    try { localStorage.removeItem(routeKey(route)); } catch (cleanupError) { /* 忽略 */ }
    return {};
  }
}
function persistAnswers() {
  try {
    localStorage.setItem(routeKey(state.route), JSON.stringify(state.answers));
  } catch (error) {
    toast('浏览器本地存储不可用，刷新后本次录入可能丢失');
  }
}
function lineNames() { return [...new Set(state.routes.map(r => r.source_line_name))].sort((a,b) => a.localeCompare(b,'zh-CN')); }
function toast(message) { els.toast.textContent=message; els.toast.classList.add('show'); clearTimeout(toast.timer); toast.timer=setTimeout(()=>els.toast.classList.remove('show'),1800); }

function fillLineSelect() {
  const query=els.search.value.trim().toLowerCase();
  state.filteredLines=lineNames().filter(name=>name.toLowerCase().includes(query));
  const selected=els.line.value;
  els.line.innerHTML=state.filteredLines.map(name=>`<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('');
  if (state.filteredLines.includes(selected)) els.line.value=selected;
  fillDirections();
}
function fillDirections() {
  const routes=state.routes.filter(r=>r.source_line_name===els.line.value);
  els.direction.innerHTML=routes.map((r,i)=>`<option value="${i}">${escapeHtml(r.direction)} · 最高${escapeHtml(r.total_price)}元</option>`).join('');
  chooseRoute();
}
function chooseRoute() {
  const routes=state.routes.filter(r=>r.source_line_name===els.line.value);
  state.route=routes[Number(els.direction.value)] || null;
  state.answers=state.route ? loadAnswers(state.route) : {};
  if (state.route) {
    let cleaned=false;
    Object.keys(state.answers).forEach(key=>{
      const origin=Number(key), destination=Number(state.answers[key]);
      if (origin >= state.route.stops.length-1 || destination <= origin || destination >= state.route.stops.length) {
        delete state.answers[key]; cleaned=true;
      }
    });
    if (cleaned) persistAnswers();
  }
  render();
}
function save() { if (!state.route) return; persistAnswers(); updateProgress(); }
function setAnswer(originIndex,destinationIndex) {
  if (!state.route || destinationIndex <= originIndex || destinationIndex >= state.route.stops.length) return;
  state.answers[originIndex]=destinationIndex; save(); renderRows();
}
function clearAnswer(originIndex) { delete state.answers[originIndex]; save(); renderRows(); }

function render() {
  const route=state.route; els.export.disabled=els.clear.disabled=!route;
  if (!route) { els.heading.innerHTML='<h2>请选择线路</h2><p>没有符合条件的线路。</p>'; els.rows.innerHTML='<div class="empty">当前没有可录入数据</div>'; els.palette.innerHTML=''; updateProgress(); return; }
  els.heading.innerHTML=`<div><h2>${escapeHtml(route.source_line_name)}</h2><p>${escapeHtml(route.direction)}</p></div><span>1元起步 · 最高 ${escapeHtml(route.total_price)} 元</span>`;
  els.palette.innerHTML=route.stops.map((s,i)=>`<button class="station-chip" draggable="true" data-stop-index="${i}">${i+1}. ${escapeHtml(s.name)}</button>`).join('');
  els.palette.querySelectorAll('[draggable]').forEach(chip=>chip.addEventListener('dragstart',e=>e.dataTransfer.setData('text/plain',chip.dataset.stopIndex)));
  renderRows(); updateProgress();
}
function renderRows() {
  const route=state.route; if (!route) return;
  els.rows.innerHTML=route.stops.map((stop,i)=>{
    if (i === route.stops.length-1) return `<div class="entry-row terminal">
      <div class="origin"><b>${i+1}</b><span>${escapeHtml(stop.name)}</span></div>
      <div class="terminal-note">终点站，无需填写</div>
    </div>`;
    const has=Object.prototype.hasOwnProperty.call(state.answers,i), value=has?Number(state.answers[i]):i;
    // 滑杆的第 0 档（本站位置）是“无一元区间”；向前一格正好是下一站。
    const sliderValue=has?value:i;
    const destination=has?route.stops[value].name:'保持不动表示无1元可乘区间';
    return `<div class="entry-row ${has?'filled':''}" data-origin="${i}">
      <div class="origin"><b>${i+1}</b><span>${escapeHtml(stop.name)}</span></div>
      <div class="range-wrap"><input type="range" min="${i}" max="${route.stops.length-1}" value="${sliderValue}" aria-label="${escapeHtml(stop.name)}的1元最远到站"><small>${has?`${value+1}/${route.stops.length}`:'无区间'}</small></div>
      <div class="destination"><strong>${escapeHtml(destination)}</strong>${has?'<button type="button" title="清除此站">×</button>':''}</div>
    </div>`;
  }).join('');
  els.rows.querySelectorAll('.entry-row').forEach(row=>{
    const origin=Number(row.dataset.origin), range=row.querySelector('input');
    if (!range) return;
    range.addEventListener('input',()=>{
      const destinationIndex=Number(range.value);
      if (destinationIndex === origin) {
        delete state.answers[origin];
        row.classList.remove('filled');
        row.querySelector('.range-wrap small').textContent='无区间';
        row.querySelector('.destination strong').textContent='保持不动表示无1元可乘区间';
        save();
        return;
      }
      state.answers[origin]=destinationIndex;
      row.classList.add('filled');
      row.querySelector('.range-wrap small').textContent=`${destinationIndex+1}/${route.stops.length}`;
      row.querySelector('.destination strong').textContent=route.stops[destinationIndex].name;
      save();
    });
    range.addEventListener('change',renderRows);
    row.querySelector('.destination button')?.addEventListener('click',()=>clearAnswer(origin));
    row.addEventListener('dragover',e=>{e.preventDefault(); row.classList.add('drag-over');});
    row.addEventListener('dragleave',()=>row.classList.remove('drag-over'));
    row.addEventListener('drop',e=>{e.preventDefault(); row.classList.remove('drag-over'); setAnswer(origin,Number(e.dataTransfer.getData('text/plain')));});
  });
}
function updateProgress() {
  const total=Math.max(0,(state.route?.stops.length||0)-1), count=Object.keys(state.answers).length;
  els.progress.textContent=`${count} / ${total}`; els.bar.style.width=total?`${count/total*100}%`:'0%';
}
function safeFilename(value) { return value.replace(/[<>:"/\\|?*]/g,c=>({'<':'＜','>':'＞',':':'：','"':'＂','/':'／','\\':'＼','|':'｜','?':'？','*':'＊'}[c])); }
async function exportTxt() {
  const route=state.route; if (!route) return;
  const heading=`${route.source_line_name} 方向：${route.end_stop} 各站及此站1元最远到站区间`;
  const lines=route.stops.map((stop,i)=>`${i+1}.${stop.name}${state.answers[i] == null ? '' : ` ${route.stops[state.answers[i]].name}`}`);
  const content=[heading,...lines].join('\n')+'\n';
  els.export.disabled=true;
  try {
    const response=await fetch('/api/fare-entry',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({line_name:route.source_line_name,end_stop:route.end_stop,content})});
    const result=await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error||'保存失败');
    toast(result.rebuild_error ? `已保存，但地图数据重建失败：${result.rebuild_error}` : `已保存到 processed：${result.filename}`);
  } catch (error) {
    const blob=new Blob(['\ufeff'+content],{type:'text/plain;charset=utf-8'});
    const link=document.createElement('a'); link.href=URL.createObjectURL(blob); link.download=safeFilename(`${route.source_line_name} 方向：${route.end_stop}.txt`); link.click(); URL.revokeObjectURL(link.href);
    toast('本地保存服务未连接，已改为浏览器下载');
  } finally { els.export.disabled=false; }
}

els.search.addEventListener('input',fillLineSelect); els.line.addEventListener('change',fillDirections); els.direction.addEventListener('change',chooseRoute); els.export.addEventListener('click',exportTxt);
els.clear.addEventListener('click',()=>{ if(state.route && confirm('清空当前方向的全部录入内容？')) { state.answers={}; save(); renderRows(); toast('已清空当前方向'); }});

const dataVersion=new URLSearchParams(window.location.search).get('data')||'';
const dataQuery=dataVersion?`?v=${encodeURIComponent(dataVersion)}`:'';
fetch(`./data/eligible_routes.json${dataQuery}`,{cache:'no-cache'}).then(r=>r.json()).then(routes=>{
  state.routes=routes.filter(r=>r.fare_type==='starts_at_one'); fillLineSelect();
}).catch(()=>{ els.rows.innerHTML='<div class="empty">数据载入失败，请确认本地服务正在运行。<button type="button" onclick="location.reload()">重试加载</button></div>'; });
