// Copyright (c) 2026 Ansel
// SPDX-License-Identifier: MPL-2.0
/* Downloaded media stays local; preview URLs are issued by the desktop bridge. */
'use strict';
window.Videos = (() => {
  let request = 0, playRequest = 0, lastTaskKey = "", lastItemsKey = "";
  let contextMenu = null, menuAnchor = null, menuEvents = null, pageObserver = null, activePlayer = null;
  let scanTimer = null, scanGeneration = 0;
  const deleting = new Set();
  const selectedIds = new Set();
  let batchMode = false, batchBusy = false;
  let cleaningMissing = false;
  let currentItems = new Map();
  let availability = 'available', savedScroll = 0, pendingContext = null;
  let locatedVideoId = null, locateFrame = 0;
  let catalogLoaded = false;
  const playIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 5 11 7-11 7Z"/></svg>';
  function stopLocating() {
    locatedVideoId = null;
    cancelAnimationFrame(locateFrame); locateFrame = 0;
  }
  function settleLocatedVideo() {
    if (!locatedVideoId || locateFrame) return;
    locateFrame = requestAnimationFrame(() => {
      locateFrame = 0;
      if (AppState.currentView !== 'videos' || !locatedVideoId) return;
      const card = [...document.querySelectorAll('#videoGrid .video-card')].find(node => node.dataset.videoId === locatedVideoId);
      card?.classList.add('is-located');
      card?.scrollIntoView({block: 'center'});
    });
  }
  function mediaUrl(value) {
    if (typeof value !== "string") return "";
    if (/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value)) return value;
    try {
      const url = new URL(value);
      return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && !url.username && !url.password ? url.href : "";
    } catch (_) { return ""; }
  }
  function duration(value) {
    const seconds = Math.floor(Number(value));
    if (!Number.isFinite(seconds) || seconds < 1) return "";
    return (seconds >= 3600 ? Math.floor(seconds / 3600) + ":" : "")
      + (seconds >= 3600 ? String(Math.floor(seconds / 60) % 60).padStart(2,"0") : Math.floor(seconds / 60))
      + ":" + String(seconds % 60).padStart(2,"0");
  }
  function setStatus(message, error) {
    const node = document.getElementById("videosStatus");
    if (node) { node.textContent = message; node.setAttribute("role",error ? "alert" : "status"); }
  }
  function stopScanPoll() { ++scanGeneration; clearTimeout(scanTimer); scanTimer = null; }
  function updateCancelButton(scan) {
    const button = document.getElementById('cancelVideoScan');
    if (!button) return;
    const running = scan?.running === true;
    const cancelling = running && scan?.state === 'cancelling';
    button.hidden = !running;
    button.disabled = cancelling;
    button.textContent = cancelling ? '正在取消…' : '取消扫描';
    button.setAttribute('aria-label', cancelling ? '正在取消视频扫描' : '取消视频扫描');
  }
  function scanStatus(scan) {
    if (!scan || scan.running !== true) return;
    const visited = Math.max(0, Number(scan.visited) || 0);
    updateCancelButton(scan);
    setStatus(scan.state === 'cancelling'
      ? '正在取消扫描（已读取 ' + visited + ' 个视频）'
      : '正在扫描（已读取 ' + visited + ' 个视频）');
    document.getElementById('videoGrid')?.setAttribute('aria-busy', 'true');
    if (!currentItems.size) {
      listState('正在读取视频');
      const detail = document.querySelector('#videosReadState p');
      if (detail) detail.textContent = '已读取 ' + visited + ' 个视频';
    }
  }
  function followScan(scan) {
    stopScanPoll();
    if (scan?.running !== true || typeof AppApi.videoScanStatus !== 'function') return;
    const generation = scanGeneration;
    function failed() {
      if (currentItems.size) {
        setStatus('扫描暂时中断，可重新刷新', true);
        document.getElementById('videoGrid')?.setAttribute('aria-busy', 'false');
      } else listState('扫描暂时中断', true);
    }
    async function poll() {
      if (generation !== scanGeneration || AppState.currentView !== 'videos') return;
      try {
        const result = await AppApi.videoScanStatus();
        if (generation !== scanGeneration || AppState.currentView !== 'videos') return;
        if (!result?.ok) { failed(); return; }
        if (result.scan?.running === true) {
          scanStatus(result.scan);
          scanTimer = setTimeout(poll, 1000);
        } else {
          updateCancelButton(result.scan);
          // Discovery completion may add records without changing task progress.
          // Fetch the catalog once; polling itself does not regenerate covers.
          await refresh(false);
          if (result.scan?.state === 'cancelled') {
            setStatus('扫描已取消，已登记的视频保留');
          }
        }
      } catch (_) {
        if (generation === scanGeneration && AppState.currentView === 'videos') failed();
      }
    }
    scanTimer = setTimeout(poll, 1000);
  }
  async function cancelScan() {
    const button = document.getElementById('cancelVideoScan');
    if (!button || button.disabled || typeof AppApi.cancelVideoScan !== 'function') return;
    button.disabled = true;
    button.textContent = '正在取消…';
    setStatus('正在停止扫描，已登记的视频会保留');
    try {
      const result = await AppApi.cancelVideoScan();
      if (!result?.ok) throw new Error(result?.error || result?.message || '无法取消扫描');
      if (result.scan?.running === true) {
        scanStatus(result.scan);
        followScan(result.scan);
      } else {
        updateCancelButton(result.scan);
        await refresh(false);
        if (result.scan?.state === 'cancelled') {
          setStatus('扫描已取消，已登记的视频保留');
        }
      }
    } catch (error) {
      updateCancelButton({running:true,state:'scanning'});
      setStatus(error?.message || '无法取消扫描，请重试', true);
    }
  }
  function closeMenu(restoreFocus = false) {
    menuEvents?.abort(); menuEvents = null;
    contextMenu?.remove(); contextMenu = null;
    const anchor = menuAnchor; menuAnchor = null;
    anchor?.setAttribute("aria-expanded", "false");
    if (restoreFocus && anchor?.isConnected) anchor.focus({preventScroll:true});
  }
  function stopPlayer() {
    ++playRequest;
    if (activePlayer?.node.isConnected) closeModal();
    activePlayer = null;
  }
  async function openLocation(item) {
    try {
      const result = await AppApi.openVideoLocation(item.id);
      if (!result?.ok) toast(result?.error || result?.message || "暂时无法打开视频位置", "error");
    } catch (_) { toast("暂时无法打开视频位置，请重试", "error"); }
  }
  async function openExternalPlayer(item) {
    if (!item.source_path) { toast("找不到本地视频路径", "error"); return; }
    try {
      const result = await AppApi.playMedia({ kind: "video", source_path: item.source_path });
      if (!result?.ok) toast(result?.error || "暂时无法用系统播放器打开", "error");
    } catch (_) { toast("暂时无法用系统播放器打开，请重试", "error"); }
  }
  async function startTranscribe(item) {
    try {
      const result = await AppApi.transcribeVideo(item.id);
      if (result?.ok) {
        if (Array.isArray(result.tasks)) AppState.tasks = result.tasks;
        toast("已加入转写队列");
        if (typeof refreshAll === "function") refreshAll();
      } else if (result?.already) {
        toast(result.error || "该视频已在转写队列中");
      } else {
        toast(result?.error || "无法开始转写，请重试", "error");
      }
    } catch (_) { toast("无法开始转写，请重试", "error"); }
  }
  async function retranscribeVideo(item, jobIds) {
    try {
      const result = await AppApi.retranscribe(jobIds);
      if (result?.ok && result.created?.length) {
        toast("已提交重新转写");
        if (typeof refreshAll === "function") refreshAll();
      } else {
        toast(result?.error || "未能重新转写，请在任务页查看状态", "error");
      }
    } catch (_) { toast("重新转写失败，请重试", "error"); }
  }
  async function relinkMissingVideo(item) {
    try {
      const picked = await AppApi.pickOpenFile();
      if (!picked?.ok || !picked.path) return;
      const result = await AppApi.relinkVideo(item.id, picked.path);
      if (!result?.ok) { toast(result?.error || "重新定位失败，请确认选择的是原视频文件", "error"); return; }
      if (Array.isArray(result.tasks)) AppState.tasks = result.tasks;
      if (AppState.currentView === "videos") {
        if (Array.isArray(result.items)) { ++request; applyItems(result.items); }
        else await refresh();
      }
      toast(result.message || "已重新关联原视频文件");
    } catch (_) { toast("重新定位失败，请重试", "error"); }
  }
  function syncBatchUi() {
    const grid = document.getElementById('videoGrid');
    const toggle = document.getElementById('videoBatchToggle');
    const bar = document.getElementById('videoBatchBar');
    const countNode = document.getElementById('videoBatchCount');
    const transBtn = document.getElementById('videoBatchTranscribeBtn');
    const delBtn = document.getElementById('videoBatchDeleteBtn');
    const allBtn = document.getElementById('videoBatchAllBtn');
    const visibleCards = grid ? [...grid.querySelectorAll('.video-card')] : [];
    const visibleIdList = visibleCards.map(c => c.dataset.videoId).filter(Boolean);
    for (const id of [...selectedIds]) {
      if (!currentItems.has(id)) selectedIds.delete(id);
    }
    if (!visibleIdList.length) batchMode = false;
    if (grid) grid.classList.toggle('is-batch-mode', batchMode);
    if (toggle) {
      toggle.hidden = !visibleIdList.length;
      toggle.textContent = batchMode ? '退出管理' : '批量管理';
      toggle.setAttribute('aria-pressed', String(batchMode));
    }
    if (bar) bar.hidden = !batchMode;
    visibleCards.forEach(card => {
      const checked = selectedIds.has(card.dataset.videoId);
      card.classList.toggle('is-selected', batchMode && checked);
      const input = card.querySelector('.video-select-input');
      if (input) input.checked = checked;
    });
    const chosen = [...selectedIds].map(id => currentItems.get(id)).filter(Boolean);
    const playableCount = chosen.filter(item => item.available === true).length;
    const deletableCount = chosen.filter(item => item.deletable === true).length;
    if (countNode) countNode.textContent = `已选 ${chosen.length} 项`;
    if (allBtn) {
      const allSelected = visibleIdList.length > 0 && visibleIdList.every(id => selectedIds.has(id));
      allBtn.textContent = allSelected ? '取消全选' : '全选当前';
    }
    if (transBtn) {
      transBtn.disabled = batchBusy || playableCount === 0;
      transBtn.textContent = playableCount > 0 ? `批量转写（${playableCount}）` : '批量转写';
    }
    if (delBtn) {
      delBtn.disabled = batchBusy || deletableCount === 0;
      delBtn.textContent = deletableCount > 0 ? `批量删除（${deletableCount}）` : '批量删除';
    }
  }
  function toggleBatchSelect(id) {
    if (!id) return;
    if (selectedIds.has(id)) selectedIds.delete(id);
    else selectedIds.add(id);
    syncBatchUi();
  }
  async function runBatchTranscribe() {
    if (batchBusy) return;
    const ids = [...selectedIds].filter(id => currentItems.get(id)?.available === true);
    if (!ids.length) { toast('请先勾选可播放的视频', 'error'); return; }
    batchBusy = true; syncBatchUi();
    try {
      const res = await AppApi.batchTranscribeVideos(ids);
      if (!res?.ok) throw new Error(res?.error || '批量加入转写失败');
      if (Array.isArray(res.tasks)) AppState.tasks = res.tasks;
      selectedIds.clear(); batchMode = false;
      syncBatchUi();
      toast(res.message || `已加入转写队列 ${ids.length} 条`);
      if (typeof refreshAll === 'function') refreshAll();
    } catch (err) {
      toast(err.message || '批量加入转写失败，请重试', 'error');
    } finally {
      batchBusy = false; syncBatchUi();
    }
  }
  function confirmBatchDelete() {
    if (batchBusy) return;
    const ids = [...selectedIds].filter(id => currentItems.get(id)?.deletable === true);
    if (!ids.length) { toast('所选视频当前不可删除', 'error'); return; }
    stopPlayer();
    const mask = openModal(
      '批量删除视频',
      `<p class="video-delete-title">将移除选中的 ${ids.length} 条视频</p><p class="video-delete-note">FoilPage 下载目录中的视频将删除本地文件，手动导入的外部视频仅移除记录并保留原文件；转写任务与文本库全部保留，正在转写的视频会自动跳过。</p><div class="video-delete-error" role="alert"></div>`,
      '<button class="btn ghost" id="videoBatchDelCancel" type="button">取消</button><button class="btn danger" id="videoBatchDelConfirm" type="button">确认删除</button>'
    );
    const cancel = mask.querySelector('#videoBatchDelCancel'), confirm = mask.querySelector('#videoBatchDelConfirm'), error = mask.querySelector('.video-delete-error');
    cancel.onclick = closeModal;
    confirm.onclick = async () => {
      if (batchBusy) return;
      batchBusy = true; confirm.disabled = true; cancel.disabled = true; error.textContent = '';
      try {
        const res = await AppApi.batchDeleteVideos(ids);
        if (!res?.ok) throw new Error(res?.error || '批量删除未完成');
        if (mask.isConnected) closeModal();
        if (Array.isArray(res.tasks)) AppState.tasks = res.tasks;
        selectedIds.clear(); batchMode = false;
        if (AppState.currentView === 'videos') {
          if (Array.isArray(res.items)) { ++request; applyItems(res.items); }
          else await refresh();
        }
        toast(res.message || `已移除 ${res.removed || ids.length} 条视频`);
      } catch (err) {
        const message = err.message || '批量删除失败，请重试';
        if (mask.isConnected) error.textContent = message;
        else toast(message, 'error');
      } finally {
        batchBusy = false; syncBatchUi();
        if (mask.isConnected) { confirm.disabled = false; cancel.disabled = false; }
      }
    };
  }
  function confirmCleanMissing() {
    if (cleaningMissing) return;
    const missingItems = [...currentItems.values()].filter(item => item.available !== true && item.deletable !== false);
    if (!missingItems.length) { toast("没有可清理的失效视频记录"); return; }
    stopPlayer();
    const mask = openModal(
      "清理全部失效记录",
      `<p class="video-delete-title">将移除 ${missingItems.length} 条文件已缺失的视频记录</p><p class="video-delete-note">仅清理视频库中已失效的本地路径索引，不会删除磁盘上的任何文件，转写任务与文本库全部保留。</p><div class="video-delete-error" role="alert"></div>`,
      '<button class="btn ghost" id="videoCleanCancel" type="button">取消</button><button class="btn danger" id="videoCleanConfirm" type="button">确认清理</button>'
    );
    const cancel = mask.querySelector("#videoCleanCancel"), confirm = mask.querySelector("#videoCleanConfirm"), error = mask.querySelector(".video-delete-error");
    cancel.onclick = closeModal;
    confirm.onclick = async () => {
      if (cleaningMissing) return;
      cleaningMissing = true; confirm.disabled = true; cancel.disabled = true; error.textContent = "";
      try {
        const result = await AppApi.removeMissingVideos();
        if (!result?.ok) throw new Error(result?.error || "清理失败，请重试");
        if (mask.isConnected) closeModal();
        if (Array.isArray(result.tasks)) AppState.tasks = result.tasks;
        if (AppState.currentView === "videos") {
          availability = 'available';
          if (Array.isArray(result.items)) { ++request; applyItems(result.items); }
          else await refresh();
        }
        toast(result.message || "已清理失效视频记录");
      } catch (failure) {
        const message = failure.message || "清理失败，请重试";
        if (mask.isConnected) error.textContent = message;
        else toast(message, "error");
      } finally {
        cleaningMissing = false;
        if (mask.isConnected) { confirm.disabled = false; cancel.disabled = false; }
      }
    };
  }
  function confirmDelete(item) {
    if (item.deletable !== true || deleting.has(item.id)) return;
    stopPlayer();
    const mask = openModal(item.delete_label || "删除视频", '<p class="video-delete-title"></p><p class="video-delete-note"></p><div class="video-delete-error" role="alert"></div>', '<button class="btn" id="videoDeleteCancel" type="button">取消</button><button class="btn danger" id="videoDeleteConfirm" type="button">删除</button>');
    mask.querySelector(".video-delete-title").textContent = item.title || "未命名视频";
    mask.querySelector(".video-delete-note").textContent = item.deletion_note || "该操作将移除 FoilPage 中的视频，无法撤销。请确认后继续。";
    const cancel = mask.querySelector("#videoDeleteCancel"), confirm = mask.querySelector("#videoDeleteConfirm"), error = mask.querySelector(".video-delete-error");
    confirm.textContent = item.delete_label || "删除";
    cancel.onclick = closeModal;
    confirm.onclick = async () => {
      if (deleting.has(item.id)) return;
      deleting.add(item.id); confirm.disabled = true; cancel.disabled = true; error.textContent = "";
      const index = [...document.querySelectorAll(".video-card")].findIndex(card => card.dataset.videoId === item.id);
      try {
        const result = await AppApi.deleteVideo(item.id);
        if (!result?.ok) throw new Error(result?.error || result?.message || "视频未删除，请重试");
        if (activePlayer?.id === item.id) stopPlayer();
        if (mask.isConnected) closeModal();
        if (Array.isArray(result.tasks)) AppState.tasks = result.tasks;
        else {
          try { const tasks = await AppApi.tasks(); if (Array.isArray(tasks)) AppState.tasks = tasks; } catch (_) { /* The next task snapshot will reconcile the list. */ }
        }
        if (AppState.currentView === "videos") {
          if (Array.isArray(result.items)) { ++request; applyItems(result.items); }
          else await refresh();
          const anchors = [...document.querySelectorAll(".video-menu-trigger")];
          (anchors[Math.min(Math.max(index,0),anchors.length-1)] || document.getElementById("refreshVideos"))?.focus({preventScroll:true});
        }
        toast(result.message || "视频已删除");
      } catch (failure) {
        const message = failure.message || "视频未删除，请重试";
        if (mask.isConnected) error.textContent = message;
        else toast(message,"error");
      } finally {
        deleting.delete(item.id);
        if (mask.isConnected) { confirm.disabled = false; cancel.disabled = false; }
      }
    };
  }
  function showMenu(item, anchor, point) {
    if (!point && contextMenu && menuAnchor === anchor) { closeMenu(true); return; }
    closeMenu();
    menuAnchor = anchor; anchor.setAttribute("aria-expanded", "true");
    const menu = document.createElement("div"); contextMenu = menu;
    menu.className = "ctx-menu video-context-menu"; menu.setAttribute("role","menu"); menu.setAttribute("aria-label", "视频操作"); menu.tabIndex = -1;
    const taskIds = Array.isArray(item.task_ids) ? item.task_ids : [];
    const jobIds = taskIds.filter(id => id.startsWith('job:'));
    const visibleTasks = taskIds.filter(id => AppState.tasks.some(task => task.task_id === id));
    const coverButton = anchor.closest('.video-card')?.querySelector('.video-cover');
    const sourceUrl = typeof item.source_url === 'string' ? item.source_url.trim() : '';
    const httpSourceUrl = /^https?:\/\//i.test(sourceUrl) ? sourceUrl : '';
    const groups = [];

    const primaryGroup = [];
    if (item.available === true) {
      primaryGroup.push({
        label: "播放视频",
        icon: '<polygon points="6 4 20 12 6 20 6 4"/>',
        run: () => play(item, coverButton || anchor),
      });
      if (item.source_path) {
        primaryGroup.push({
          label: "用系统播放器打开",
          icon: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14 21 3"/>',
          run: () => openExternalPlayer(item),
        });
      }
      primaryGroup.push(jobIds.length ? {
        label: "重新转写",
        icon: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
        run: () => retranscribeVideo(item, jobIds),
      } : {
        label: "开始转写",
        icon: '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/>',
        run: () => startTranscribe(item),
      });
    }
    if (primaryGroup.length) groups.push(primaryGroup);

    const locateGroup = [];
    if (item.available !== true) {
      locateGroup.push({
        label: "重新定位文件…",
        icon: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
        run: () => relinkMissingVideo(item),
      });
    }
    locateGroup.push({
      label: "打开所在位置",
      icon: '<path d="M3 7h7l2 2h9v10H3z"/><path d="M3 7V5h7l2 2"/>',
      disabled: item.available !== true,
      run: () => openLocation(item),
    });
    if (visibleTasks.length) {
      locateGroup.push({
        label: '在任务中定位',
        icon: '<path d="M9 6h11M9 12h11M9 18h11M3 6h1M3 12h1M3 18h1"/>',
        run: () => MaterialNavigation.go('workbench', {taskIds: visibleTasks}),
      });
    }
    if (jobIds.length) {
      locateGroup.push({
        label: '查看转写结果',
        icon: '<path d="M4 4h16v16H4zM8 8h8M8 12h8M8 16h5"/>',
        run: () => MaterialNavigation.go('library', {taskIds: jobIds}),
      });
    }
    groups.push(locateGroup);

    const copyGroup = [];
    if (httpSourceUrl) {
      copyGroup.push({
        label: "打开原视频网页",
        icon: '<circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8"/><path d="M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18"/>',
        run: () => AppApi.openUrl(httpSourceUrl).then(res => { if (res?.ok === false) toast(res.error || "无法打开网页", "error"); }).catch(() => toast("无法打开网页", "error")),
      });
    }
    if (sourceUrl) {
      copyGroup.push({
        label: "复制原视频链接",
        icon: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
        run: () => copyText(sourceUrl, "已复制原视频链接"),
      });
    }
    if (item.source_path) {
      copyGroup.push({
        label: "复制文件路径",
        icon: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
        run: () => copyText(item.source_path, "已复制文件路径"),
      });
    }
    if (copyGroup.length) groups.push(copyGroup);

    groups.push([{
      label: item.delete_label || "删除",
      icon: '<path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7"/>',
      disabled: item.deletable !== true || deleting.has(item.id),
      danger: true,
      run: () => confirmDelete(item),
    }]);

    const list = document.createElement("div");
    list.className = "menu-list";
    groups.forEach((group, groupIndex) => {
      if (groupIndex > 0) {
        const sep = document.createElement("div");
        sep.className = "menu-sep";
        sep.setAttribute("role", "separator");
        list.append(sep);
      }
      group.forEach(action => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "ctx-item menu-item" + (action.danger ? " danger" : "");
        button.setAttribute("role", "menuitem");
        button.disabled = Boolean(action.disabled);
        button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+action.icon+'</svg>';
        const label = document.createElement("span");
        label.textContent = action.label;
        button.append(label);
        button.onclick = () => { closeMenu(true); action.run(); };
        list.append(button);
      });
    });
    menu.append(list);
    if (item.deletable !== true && item.deletion_note) { const note = document.createElement("div"); note.className = "video-menu-note"; note.textContent = item.deletion_note; menu.append(note); }
    document.body.append(menu);
    const pad = 12, gap = 6;
    const r = anchor.getBoundingClientRect(), box = menu.getBoundingClientRect();
    if (point) {
      const x = point.x + box.width + pad > innerWidth ? point.x - box.width : point.x;
      const y = point.y + box.height + pad > innerHeight ? point.y - box.height : point.y;
      menu.style.left = Math.max(pad, Math.min(x, innerWidth - box.width - pad)) + "px";
      menu.style.top = Math.max(pad, Math.min(y, innerHeight - box.height - pad)) + "px";
    } else {
      const preferBelow = r.bottom + gap + box.height <= innerHeight - pad || r.top - gap - box.height < pad;
      const top = preferBelow ? r.bottom + gap : r.top - box.height - gap;
      menu.style.left = Math.max(pad, Math.min(r.right - box.width, innerWidth - box.width - pad)) + "px";
      menu.style.top = Math.max(pad, Math.min(top, innerHeight - box.height - pad)) + "px";
    }
    const buttons = [...menu.querySelectorAll("button:not(:disabled)")];
    menuEvents = new AbortController(); const signal = menuEvents.signal;
    document.addEventListener("pointerdown", event => { if (!menu.contains(event.target) && !anchor.contains(event.target)) closeMenu(); }, {capture:true,signal});
    document.addEventListener("keydown", event => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeMenu(true); return; }
      if (event.key === "Tab") { closeMenu(true); return; }
      if (!["ArrowDown","ArrowUp","Home","End"].includes(event.key)) return;
      event.preventDefault();
      const index = buttons.indexOf(document.activeElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length-1 : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }, {capture:true,signal});
    window.addEventListener("resize",()=>closeMenu(),{signal});
    const initialScroll = new WeakMap();
    for (let node = anchor; node && node !== document; node = node.parentElement) {
      initialScroll.set(node, `${node.scrollTop}:${node.scrollLeft}`);
    }
    initialScroll.set(document, `${window.scrollY}:${window.scrollX}`);
    document.addEventListener("scroll",event=>{
      if(menu.contains(event.target)) return;
      const target = event.target;
      const current = target === document ? `${window.scrollY}:${window.scrollX}` : `${target?.scrollTop}:${target?.scrollLeft}`;
      if (initialScroll.has(target) && initialScroll.get(target) === current) return;
      closeMenu();
    },{capture:true,signal});
    (buttons[0] || menu).focus({preventScroll:true});
  }
  async function play(item, button) {
    if (button.disabled || item.available !== true || deleting.has(item.id)) return;
    closeMenu(); stopPlayer();
    const serial = ++playRequest;
    button.disabled = true;
    setStatus("正在打开视频…");
    try {
      const result = await AppApi.videoPreview(item.id);
      if (serial !== playRequest || AppState.currentView !== "videos" || currentItems.get(item.id)?.available !== true) return;
      const url = result?.ok && mediaUrl(result.preview_url);
      if (!url || url.startsWith("data:")) { setStatus(result?.error || "视频暂时无法打开",true); return; }
      const compatUrl = result?.compat_url ? mediaUrl(result.compat_url) : "";
      const needsCompat = result?.needs_compat === true && Boolean(compatUrl);
      const mask = openModal(
        result.title || item.title || "视频",
        '<div class="video-stage"><video class="video-player" controls playsinline preload="metadata"></video><div class="video-player-state" role="status"></div></div>'
      );
      mask.classList.add("is-video-player");
      const dialog = mask.querySelector(".modal");
      dialog.classList.add("is-video-player");
      const stage = mask.querySelector(".video-stage");
      const video = mask.querySelector("video"), status = mask.querySelector(".video-player-state");
      const playerEvents = new AbortController();
      const { signal } = playerEvents;
      let watchdogTimer = null, idleTimer = null;
      let usingCompat = needsCompat;
      let compatAttempted = needsCompat;
      const cleanup = () => {
        clearTimeout(watchdogTimer); watchdogTimer = null;
        clearTimeout(idleTimer); idleTimer = null;
        playerEvents.abort();
        if (activePlayer?.node === video) activePlayer = null;
      };
      mask._onClose = cleanup;
      activePlayer = { id: item.id, node: video };

      const setPlayerState = (message, { alert = false, showExternal = false } = {}) => {
        if (!status.isConnected) return;
        status.replaceChildren();
        status.classList.toggle("is-alert", Boolean(alert));
        status.setAttribute("role", alert ? "alert" : "status");
        if (!message) {
          dialog.classList.remove("has-player-state");
          return;
        }
        dialog.classList.add("has-player-state");
        const copy = document.createElement("span");
        copy.className = "video-player-state-text";
        copy.textContent = message;
        status.append(copy);
        if (showExternal && item.source_path) {
          const extBtn = document.createElement("button");
          extBtn.type = "button";
          extBtn.className = "btn small video-external-btn";
          extBtn.textContent = "用系统播放器打开";
          extBtn.onclick = () => openExternalPlayer(item);
          status.append(extBtn);
        }
      };

      const viewportBounds = () => ({
        maxW: Math.max(160, Math.floor(window.innerWidth - 44)),
        maxH: Math.max(120, Math.floor(window.innerHeight - 44)),
      });

      const fitStagePlaceholder = (vw, vh) => {
        if (!vw || !vh || !stage.isConnected) return;
        const { maxW, maxH } = viewportBounds();
        const scale = Math.min(1, maxW / vw, maxH / vh);
        stage.style.width = Math.max(240, Math.round(vw * scale)) + "px";
        stage.style.height = Math.max(136, Math.round(vh * scale)) + "px";
      };

      // 无边框自适应比例：按实际画面比例贴合当前视口（零滚动条、不放大极小视频、随窗口缩放重算）。
      const fitPlayer = () => {
        const vw = video.videoWidth, vh = video.videoHeight;
        if (!vw || !vh || !video.isConnected) return;
        const { maxW, maxH } = viewportBounds();
        const scale = Math.min(1, maxW / vw, maxH / vh);
        const width = Math.max(1, Math.round(vw * scale));
        const height = Math.max(1, Math.round(vh * scale));
        stage.style.width = "";
        stage.style.height = "";
        video.style.width = width + "px";
        video.style.height = height + "px";
      };

      const revealChrome = () => {
        clearTimeout(idleTimer);
        dialog.classList.remove("is-ui-idle");
        if (!video.paused && !video.ended) {
          idleTimer = setTimeout(() => {
            if (dialog.isConnected && !video.paused && !video.ended) {
              dialog.classList.add("is-ui-idle");
            }
          }, 1600);
        }
      };

      const syncPlayChrome = () => {
        const playing = !video.paused && !video.ended;
        dialog.classList.toggle("is-playing", playing);
        clearTimeout(idleTimer);
        // 开播即进入纯净无边框画面，避免遮挡竖屏视频顶部字幕；移动指针、暂停或键盘聚焦关闭按钮时再浮现顶栏。
        dialog.classList.toggle("is-ui-idle", playing);
      };

      const switchToCompat = () => {
        if (compatAttempted || !compatUrl || !video.isConnected || serial !== playRequest) return false;
        compatAttempted = true;
        usingCompat = true;
        clearTimeout(watchdogTimer);
        setPlayerState("当前视频编码不兼容，正在准备兼容画面…");
        video.pause();
        video.removeAttribute("poster");
        video.src = compatUrl;
        video.load();
        video.play().catch(() => {
          if (video.isConnected && !video.error) setPlayerState("点击播放开始观看");
        });
        return true;
      };

      const checkBlackOrFrozen = () => {
        if (!video.isConnected || serial !== playRequest) return;
        const missingFrame = video.readyState >= 1 && (video.videoWidth === 0 || video.videoHeight === 0);
        const frozenFrame = (
          !video.paused && !video.ended && video.currentTime > 0.6 && video.readyState >= 2 &&
          typeof video.getVideoPlaybackQuality === "function" &&
          video.getVideoPlaybackQuality().totalVideoFrames === 0
        );
        if (!missingFrame && !frozenFrame) return;
        if (switchToCompat()) return;
        if (usingCompat && missingFrame) {
          const msg = item.source_path
            ? "未检测到可显示的视频画面，可尝试用系统播放器打开"
            : "未检测到可显示的视频画面";
          setPlayerState(msg, { alert: true, showExternal: true });
        }
      };

      // 优先用后端探测尺寸（或卡片封面比例）在转码/首帧前稳住舞台比例，消除跳动。
      const hintW = Number(result.width) || 0, hintH = Number(result.height) || 0;
      if (hintW > 0 && hintH > 0) {
        fitStagePlaceholder(hintW, hintH);
      } else if (needsCompat) {
        const coverImg = button.querySelector("img");
        if (coverImg?.naturalWidth && coverImg?.naturalHeight) {
          const factor = Math.max(1, 720 / Math.max(coverImg.naturalWidth, coverImg.naturalHeight));
          fitStagePlaceholder(Math.round(coverImg.naturalWidth * factor), Math.round(coverImg.naturalHeight * factor));
        }
      }

      video.addEventListener("loadedmetadata", () => {
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          fitPlayer();
        } else {
          checkBlackOrFrozen();
        }
      }, { signal });
      video.addEventListener("loadeddata", () => {
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          fitPlayer();
          if (usingCompat) setPlayerState("");
        } else {
          checkBlackOrFrozen();
        }
      }, { signal });
      video.addEventListener("playing", () => {
        syncPlayChrome();
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          fitPlayer();
          setPlayerState("");
        }
        clearTimeout(watchdogTimer);
        watchdogTimer = setTimeout(checkBlackOrFrozen, 900);
      }, { signal });
      video.addEventListener("timeupdate", checkBlackOrFrozen, { signal });
      video.addEventListener("pause", syncPlayChrome, { signal });
      video.addEventListener("ended", syncPlayChrome, { signal });
      video.addEventListener("error", () => {
        if (switchToCompat()) return;
        const msg = item.source_path
          ? "视频暂时无法在内置播放器解码，可尝试用系统播放器打开"
          : "视频暂时无法播放，请检查文件";
        setPlayerState(msg, { alert: true, showExternal: true });
      }, { signal });

      window.addEventListener("resize", () => {
        if (video.videoWidth > 0 && video.videoHeight > 0) fitPlayer();
        else if (hintW > 0 && hintH > 0 && stage.style.width) fitStagePlaceholder(hintW, hintH);
      }, { signal });
      dialog.addEventListener("pointermove", revealChrome, { signal });
      dialog.addEventListener("focusin", revealChrome, { signal });
      dialog.addEventListener("keydown", (event) => {
        if (event.code === "Space" && document.activeElement === dialog) {
          event.preventDefault();
          if (video.paused) video.play().catch(() => {});
          else video.pause();
        }
      }, { signal });

      const poster = mediaUrl(result.thumbnail_url || item.thumbnail_url);
      if (poster) video.poster = poster;
      video.setAttribute("aria-label", result.title || item.title || "视频播放");
      if (needsCompat) {
        setPlayerState("正在准备兼容画面，请稍候…");
        video.src = compatUrl;
      } else {
        video.src = url;
      }
      video.play().catch(() => {
        if (video.isConnected && !video.error && !needsCompat) setPlayerState("点击播放开始观看");
      });
      setStatus("");
    } catch (_) { if (serial === playRequest) setStatus("视频暂时无法打开，请重试",true); }
    finally { if (button.isConnected) button.disabled = item.available !== true || deleting.has(item.id); }
  }
  function cards(items) {
    const grid = document.getElementById("videoGrid");
    if (!grid) return;
    const active = contextMenu?.contains(document.activeElement) ? menuAnchor : document.activeElement;
    const previous = active?.closest?.('.video-card'), focusId = previous?.dataset.videoId;
    const focusCover = active?.classList.contains('video-cover');
    const allCards = () => [...grid.querySelectorAll('.video-card')];
    const oldIndex = allCards().indexOf(previous), scroll = grid.scrollTop;
    closeMenu(); grid.replaceChildren();
    grid.classList.toggle('is-missing-list', availability === 'missing');
    if (!items.length) {
      const missingCount = [...currentItems.values()].filter(item => item.available !== true).length;
      if (currentItems.size && availability === 'available' && missingCount > 0) {
        grid.innerHTML = `<div class="empty"><span class="empty-symbol" aria-hidden="true">${playIcon}</span><div class="big">当前没有可播放的视频</div><div class="sub">还有 ${missingCount} 条原文件已移走的历史记录，可在筛选下拉中查看、重定位或一键清理。</div><div class="empty-actions"><button class="btn primary small" type="button" data-act="download">下载视频</button><button class="btn ghost small" type="button" data-act="missing">查看缺失记录</button></div></div>`;
        grid.querySelector('[data-act="download"]').onclick = () => switchView("links");
        grid.querySelector('[data-act="missing"]').onclick = () => {
          availability = 'missing';
          applyItems([...currentItems.values()]);
          document.getElementById('videoGrid').scrollTop = 0;
        };
        return;
      }
      if (currentItems.size && availability !== 'all') {
        grid.innerHTML = '<div class="empty"><div class="big">没有匹配的视频</div><div class="sub">切换筛选即可查看其他视频。</div><button class="btn small" type="button">查看全部视频</button></div>';
        grid.querySelector('button').onclick = resetFilters;
        return;
      }
      grid.innerHTML = '<div class="empty"><span class="empty-symbol" aria-hidden="true">'+playIcon+'</span><div class="big">视频会留在这里</div><div class="sub">下载完成后，点击封面即可播放。</div><div class="empty-actions"><button class="btn primary small" type="button">下载视频</button></div></div>';
      grid.querySelector("button").onclick = () => switchView("links");
      return;
    }
    const built = [];
    items.forEach(item => {
      const card = document.createElement("article"); card.className = "video-card"; card.dataset.videoId = item.id;
      card.classList.toggle("is-unavailable", item.available !== true);
      // 封面区：图片自然比例撑高（先生 2026-10-23：混合比例瀑布流），
      // 标题/来源/日期收进悬停信息层。
      const wrap = document.createElement("div"); wrap.className = "video-cover-wrap";
      const button = document.createElement("button"); button.className = "video-cover"; button.type = "button";
      button.disabled = item.available !== true || deleting.has(item.id); button.setAttribute("aria-label", "播放 " + (item.title || "未命名视频"));
      const thumbnail = mediaUrl(item.thumbnail_url);
      card.classList.toggle("has-no-cover", !thumbnail);
      const coverNote = document.createElement("span"); coverNote.className = "video-cover-note";
      coverNote.textContent = "暂无封面";
      coverNote.setAttribute("aria-hidden", "true"); coverNote.hidden = !!thumbnail || item.available !== true;
      if (thumbnail) {
        const image = document.createElement("img"); image.src = thumbnail; image.alt = ""; image.loading = "lazy"; image.decoding = "async";
        // 列归属在初配时定死，图片后载只影响列的自然高度，不重排
        // （重排会挪卡丢焦点）。
        image.onload = () => { image.classList.add("is-loaded"); settleLocatedVideo(); };
        image.onerror = () => {
          image.remove();
          button.classList.add("no-thumb");
          card.classList.add("has-no-cover");
          coverNote.hidden = item.available !== true;
          settleLocatedVideo();
        };
        button.append(image);
      } else {
        button.classList.add("no-thumb");
      }
      const glyph = document.createElement("span"); glyph.className = "video-play";
      glyph.innerHTML = item.available === true ? playIcon : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6M8 15h8"/></svg>';
      button.append(glyph, coverNote);
      const time = duration(item.duration_seconds);
      if (time) { const badge = document.createElement("span"); badge.className = "video-duration"; badge.textContent = time; button.append(badge); }
      button.onclick = () => { if (batchMode) toggleBatchSelect(item.id); else play(item, button); };
      const selectLabel = document.createElement("label");
      selectLabel.className = "video-select-check";
      selectLabel.setAttribute("aria-label", "选择 " + (item.title || "未命名视频"));
      const selectInput = document.createElement("input");
      selectInput.type = "checkbox";
      selectInput.className = "video-select-input";
      selectInput.checked = selectedIds.has(item.id);
      selectInput.onchange = () => toggleBatchSelect(item.id);
      selectLabel.onclick = event => event.stopPropagation();
      selectLabel.append(selectInput);
      const more = document.createElement("button"); more.type = "button"; more.className = "icon-btn video-menu-trigger"; more.setAttribute("aria-label", "视频操作 " + (item.title || "未命名视频")); more.setAttribute("aria-haspopup","menu"); more.setAttribute("aria-expanded","false");
      more.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
      more.onclick = () => contextMenu && menuAnchor === more ? closeMenu(true) : showMenu(item,more);
      card.oncontextmenu = event => { event.preventDefault(); showMenu(item,more,{x:event.clientX,y:event.clientY}); };
      card.onkeydown = event => {
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) { event.preventDefault(); event.stopPropagation(); showMenu(item,more); }
      };
      const info = document.createElement("div"); info.className = "video-info";
      const title = document.createElement("h2"); title.className = "video-name"; title.textContent = item.title || "未命名视频"; title.title = title.textContent;
      const meta = document.createElement("div"); meta.className = "video-meta";
      const source = document.createElement("span"); source.textContent = item.available === true ? (item.source || "本地视频") : "文件不可用";
      const date = document.createElement("span"); date.textContent = String(item.downloaded_at || "").slice(0,10);
      meta.append(source,date);
      if (time) { const length = document.createElement("span"); length.textContent = time; meta.append(length); }
      info.append(title,meta);
      if (item.available !== true && item.source_path) {
        const path = document.createElement('div'); path.className = 'video-path';
        path.textContent = item.source_path; path.title = item.source_path; info.append(path);
      }
      wrap.append(selectLabel, button, more, info); card.append(wrap); built.push(card);
    });
    if (availability === 'missing') { masonryCards = []; grid.append(...built); }
    else layoutMasonry(grid, built);
    syncBatchUi();
    watchGrid(grid);
    grid.scrollTop = scroll;
    if (focusId) {
      const rows = allCards();
      const row = rows.find(card => card.dataset.videoId === focusId) || rows[Math.min(Math.max(oldIndex,0),rows.length-1)];
      const control = row?.querySelector(focusCover ? '.video-cover:not(:disabled)' : '.video-menu-trigger') || row?.querySelector('.video-menu-trigger') || document.getElementById('refreshVideos');
      control?.focus({preventScroll:true});
    }
  }
  // 瀑布流改列分配：CSS 多列在定高容器里会向右溢出成横向滚动（先生 2026-10-25
  // 实机复现），改为 JS 把卡片分进等宽列、容器纵向滚动，保留混排与填充。
  let masonryCards = [], masonryFrame = 0, gridObserver = null, lastGridWidth = 0;
  function scheduleMasonry() {
    if (masonryFrame) return;
    masonryFrame = requestAnimationFrame(() => { masonryFrame = 0; const grid = document.getElementById("videoGrid"); if (grid?.querySelector(".video-col")) layoutMasonry(grid, masonryCards); });
  }
  function layoutMasonry(grid, cardsList) {
    if (!cardsList.length) return;
    masonryCards = cardsList;
    const gap = 20, minCol = 240;
    const inner = grid.clientWidth - 8; // 左右 padding 4px
    lastGridWidth = inner;
    const count = Math.max(1, Math.min(cardsList.length, Math.floor((inner + gap) / (minCol + gap))));
    const colWidth = (inner - (count - 1) * gap) / count;
    const previousColumns = [...grid.children].filter(node => node.classList.contains('video-col'));
    // 等列数缩放由 flex 调整宽度，保留原节点和浏览器的滚动锚点。
    if (previousColumns.length === count && cardsList.every(card => previousColumns.includes(card.parentElement))) return;
    const focused = grid.contains(document.activeElement) ? document.activeElement : null;
    const focusedCard = focused?.closest('.video-card');
    const gridTop = grid.getBoundingClientRect().top, gridBottom = gridTop + grid.clientHeight;
    let anchor = null, anchorOffset = 0, nearest = Infinity;
    for (const card of cardsList) {
      if (!grid.contains(card)) continue;
      const rect = card.getBoundingClientRect();
      if (rect.bottom <= gridTop || rect.top >= gridBottom) continue;
      const distance = card === focusedCard ? -1 : Math.abs(rect.top - gridTop);
      if (distance < nearest) { anchor = card; anchorOffset = rect.top - gridTop; nearest = distance; }
    }
    const scrollTop = grid.scrollTop;
    const columns = Array.from({length: count}, () => document.createElement("div"));
    columns.forEach(column => column.className = "video-col");
    const heights = new Array(count).fill(0);
    cardsList.forEach(card => {
      // 首次分列或列数改变时按封面高度分配，等列数缩放已在上方返回。
      let index = 0;
      for (let i = 1; i < count; i++) if (heights[i] < heights[index]) index = i;
      columns[index].append(card);
      const image = card.querySelector(".video-cover img");
      const ratio = image?.naturalWidth && image?.naturalHeight ? image.naturalHeight / image.naturalWidth : 9 / 16;
      heights[index] += colWidth * ratio + 24;
    });
    grid.replaceChildren(...columns);
    // 换列时恢复可见卡片的相对位置，避免整列替换把长列表送回顶部。
    if (anchor) grid.scrollTop += anchor.getBoundingClientRect().top - grid.getBoundingClientRect().top - anchorOffset;
    else grid.scrollTop = scrollTop;
    focused?.focus({preventScroll: true});
  }
  // ResizeObserver 初次 observe 必回调：只能在渲染时挂一次且按宽度变化
  // 门禁，否则初次回调就会挪卡丢焦点。
  function watchGrid(grid) {
    if (gridObserver) gridObserver.disconnect();
    gridObserver = new ResizeObserver(entries => {
      const width = entries[entries.length - 1]?.contentRect.width || 0;
      if (Math.abs(width - lastGridWidth) > 1) scheduleMasonry();
    });
    gridObserver.observe(grid);
  }
  function syncFilterControl(counts) {
    const select = document.getElementById('videoAvailabilityFilter');
    if (select) {
      const optAvailable = select.querySelector('option[value="available"]');
      const optAll = select.querySelector('option[value="all"]');
      let optMissing = select.querySelector('option[value="missing"]');
      if (optAvailable) optAvailable.textContent = `可播放（${counts.available}）`;
      if (optAll) optAll.textContent = `全部视频（${counts.all}）`;
      const showMissing = counts.missing > 0 || availability === 'missing';
      if (showMissing) {
        if (!optMissing) {
          optMissing = document.createElement('option');
          optMissing.value = 'missing';
          select.append(optMissing);
        }
        optMissing.textContent = `文件已缺失（${counts.missing}）`;
      } else if (optMissing) {
        optMissing.remove();
      }
      select.value = availability;
    }
    const banner = document.getElementById('videoMissingBanner');
    if (banner) {
      const cleanable = [...currentItems.values()].filter(item => item.available !== true && item.deletable !== false).length;
      banner.hidden = !(availability === 'missing' && counts.missing > 0);
      const cleanBtn = document.getElementById('cleanMissingVideosBtn');
      if (cleanBtn) {
        cleanBtn.disabled = cleaningMissing || cleanable === 0;
        cleanBtn.textContent = cleanable > 0 ? `清理全部失效记录（${cleanable}）` : '清理全部失效记录';
      }
    }
  }
  function applyItems(items) {
    listState('');
    const safeItems = items.filter(item => item && typeof item.id === "string");
    currentItems = new Map(safeItems.map(item=>[item.id,item]));
    if (activePlayer && currentItems.get(activePlayer.id)?.available !== true) stopPlayer();
    const filtered = safeItems.filter(item => availability === 'all' || (item.available === true) === (availability === 'available'));
    const key = JSON.stringify([safeItems, availability]);
    if (key !== lastItemsKey || !document.querySelector('#videoGrid > *')) { lastItemsKey = key; cards(filtered); }
    const missing = safeItems.filter(item => item.available !== true).length;
    const counts = {all: safeItems.length, available: safeItems.length - missing, missing};
    syncFilterControl(counts);
    setStatus('');
    if (pendingContext) {
      const target = pendingContext;
      pendingContext = null;
      const grid = document.getElementById('videoGrid');
      grid.scrollTop = target.scrollTop || 0;
      if (target.videoId) {
        const card = [...grid.querySelectorAll('.video-card')].find(node => node.dataset.videoId === target.videoId);
        if (card) {
          locatedVideoId = target.videoId;
          card.classList.add('is-located'); card.scrollIntoView({block: 'center'});
          (card.querySelector('.video-cover:not(:disabled)') || card.querySelector('.video-menu-trigger')).focus({preventScroll: true});
        } else toast('该视频记录已移除，请刷新列表', 'error');
      }
    }
  }
  function resetFilters() {
    availability = 'all'; savedScroll = 0; pendingContext = null;
    applyItems([...currentItems.values()]);
    document.getElementById('videoGrid').scrollTop = 0;
  }
  function snapshot() {
    savedScroll = document.getElementById('videoGrid')?.scrollTop || 0;
    return {availability, scrollTop: savedScroll};
  }
  function listState(message, failed = false) {
    const node = document.getElementById('videosReadState');
    if (!node) return;
    node.hidden = !message;
    node.classList.toggle('is-error', failed);
    node.setAttribute('role', failed ? 'alert' : 'status');
    node.querySelector('h2').textContent = message || '';
    node.querySelector('p').textContent = failed ? '请重试，或在准备页检查本地服务。' : '正在整理本地视频与封面';
    node.querySelector('button').hidden = !failed;
    document.getElementById('videoGrid')?.setAttribute('aria-busy', String(!!message && !failed));
    document.querySelector('.videos-content')?.classList.toggle('is-reading', !!message && !failed);
  }
  async function refresh(forceScan = false) {
    const serial = ++request;
    stopScanPoll();
    setStatus('');
    // Existing media remains usable while discovery runs or a refresh fails.
    if (!currentItems.size) listState('正在读取视频');
    try {
      const result = await AppApi.videos(forceScan === true);
      if (serial !== request || AppState.currentView !== "videos") return;
      if (!result?.ok || !Array.isArray(result.items)) {
        if (currentItems.size) setStatus(result?.error || '暂时无法读取视频', true);
        else listState(result?.error || "暂时无法读取视频",true);
        return;
      }
      listState('');
      catalogLoaded = true;
      applyItems(result.items);
      scanStatus(result.scan); followScan(result.scan);
    } catch (_) {
      if (serial === request && AppState.currentView === 'videos') {
        if (currentItems.size) setStatus('暂时无法读取视频', true);
        else listState("暂时无法读取视频",true);
      }
    }
  }
  function render(context) {
    const host = document.getElementById("page-videos");
    stopLocating();
    if (context?.videoId) { availability = 'all'; }
    else if (context?.availability) { availability = context.availability; }
    pendingContext = context || {scrollTop: savedScroll};
    closeMenu(); stopPlayer(); stopScanPoll();
    if (!pageObserver) {
      pageObserver = new MutationObserver(() => {
        if (!host.classList.contains("active")) { ++request; closeMenu(); stopPlayer(); stopScanPoll(); stopLocating(); leave(); }
      });
      pageObserver.observe(host,{attributes:true,attributeFilter:["class"]});
    }
    currentItems = new Map(); lastItemsKey = '';
    catalogLoaded = false;
    host.innerHTML = '<div class="videos-layout"><div class="videos-toolbar"><span id="videosStatus" class="videos-status" role="status" aria-live="polite"></span></div><div class="videos-content"><div id="videoGrid" class="video-grid" aria-label="已下载的视频"></div><div id="videosReadState" class="media-read-state" role="status" aria-live="polite" hidden><span class="media-read-symbol" aria-hidden="true">'+playIcon+'</span><h2>正在读取视频</h2><p>正在整理本地视频与封面</p><button class="btn small" type="button" hidden>重新读取</button></div></div></div>';
    const toolbar = host.querySelector('.videos-toolbar');
    toolbar.insertAdjacentHTML('afterbegin', '<div class="video-browse-tools"><div class="video-filter-bar"><select id="videoAvailabilityFilter" class="video-filter-select" aria-label="视频筛选"><option value="available">可播放</option><option value="all">全部视频</option><option value="missing">文件已缺失</option></select><button id="videoBatchToggle" class="btn ghost small" type="button" aria-pressed="false" hidden>批量管理</button></div><div id="videoBatchBar" class="video-batch-bar" hidden><span id="videoBatchCount" class="video-batch-count">已选 0 项</span><div class="video-batch-actions"><button id="videoBatchAllBtn" class="btn ghost small" type="button">全选当前</button><button id="videoBatchTranscribeBtn" class="btn primary small" type="button" disabled>批量转写</button><button id="videoBatchDeleteBtn" class="btn danger small" type="button" disabled>批量删除</button></div></div></div><div id="videoMissingBanner" class="video-missing-banner" hidden><span>以下记录的本地原文件已不在原路径。可单独重新定位，或一键清理失效索引（保留转写任务与文本库）。</span><button id="cleanMissingVideosBtn" class="btn danger small" type="button">清理全部失效记录</button></div>');
    const grid = document.getElementById('videoGrid');
    for (const event of ['wheel', 'pointerdown', 'keydown']) grid.addEventListener(event, stopLocating, {passive: true});
    const filterSelect = document.getElementById('videoAvailabilityFilter');
    filterSelect.value = availability;
    filterSelect.onchange = () => {
      stopLocating();
      availability = filterSelect.value || 'available';
      selectedIds.clear();
      pendingContext = null;
      if (catalogLoaded) applyItems([...currentItems.values()]);
      document.getElementById('videoGrid').scrollTop = 0;
    };
    document.getElementById('videoBatchToggle').onclick = () => {
      batchMode = !batchMode;
      if (!batchMode) selectedIds.clear();
      syncBatchUi();
    };
    document.getElementById('videoBatchAllBtn').onclick = () => {
      const ids = [...document.querySelectorAll('#videoGrid .video-card')].map(c => c.dataset.videoId).filter(Boolean);
      const allSelected = ids.length > 0 && ids.every(id => selectedIds.has(id));
      if (allSelected) ids.forEach(id => selectedIds.delete(id));
      else ids.forEach(id => selectedIds.add(id));
      syncBatchUi();
    };
    document.getElementById('videoBatchTranscribeBtn').onclick = runBatchTranscribe;
    document.getElementById('videoBatchDeleteBtn').onclick = confirmBatchDelete;
    document.getElementById('cleanMissingVideosBtn').onclick = confirmCleanMissing;
    // 刷新按钮上移顶栏：位于「视频」标题右侧的动作区（先生 2026-10-25）。
    const actions = document.getElementById("viewActions");
    actions.replaceChildren();
    const refreshButton = document.createElement("button");
    refreshButton.id = "refreshVideos"; refreshButton.type = "button"; refreshButton.className = "btn ghost small";
    refreshButton.textContent = "刷新";
    refreshButton.onclick = () => refresh(true);
    const cancelButton = document.createElement("button");
    cancelButton.id = "cancelVideoScan"; cancelButton.type = "button";
    cancelButton.className = "btn ghost small"; cancelButton.hidden = true;
    cancelButton.textContent = "取消扫描";
    cancelButton.onclick = cancelScan;
    actions.append(refreshButton, cancelButton);
    document.querySelector('#videosReadState button').onclick = () => refresh(true);
    refresh(true);
  }
  function leave() {
    if (document.getElementById("refreshVideos")?.closest("#viewActions"))
      document.getElementById("viewActions")?.replaceChildren();
    if (gridObserver) { gridObserver.disconnect(); gridObserver = null; }
    cancelAnimationFrame(masonryFrame); masonryFrame = 0;
    masonryCards = [];
    selectedIds.clear();
    batchMode = false;
    currentItems = new Map();
    lastItemsKey = '';
    catalogLoaded = false;
    document.getElementById("videoGrid")?.replaceChildren();
  }
  function refreshLight() {
    const key = (AppState.tasks || []).map(task => [task.task_id,task.status,task.display_title,task.downloaded_path].join("|")).join(";");
    if (key !== lastTaskKey) { lastTaskKey = key; refresh(); }
  }
  return {render,refreshLight,snapshot};
})();
