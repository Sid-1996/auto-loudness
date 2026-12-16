/* Auto Loudness ── MAIN world 相容補丁（沒有它，B站換片會卡死）
   ──────────────────────────────────────────────────────────────
   背景：本擴充接管媒體元素（createMediaElementSource）之後，網站自己的音訊程式若再對同一個
   元素建立 MediaElementSource，Chrome 會擲出：

     InvalidStateError: Failed to execute 'createMediaElementSource' on 'AudioContext':
     HTMLMediaElement already connected previously to a different MediaElementSourceNode.

   B站播放器就有這種程式（audioEffect / loudnessNormalization，內建「響度正規化」）。
   它的 getAudioContext() 會先把 this.audioCtx 設好、才呼叫 createMediaElementSource，
   一擲例外就留下「audioCtx 有、source/gain 沒有」的半初始化狀態；
   接著它每次被觸發都會再擲一次（startLoudness 讀 this.source.connectingEffect），
   而換片時播放器要銷毀舊實例（onDispose → turnOffLoudnessNormalization → setGain →
   this.gain.gain），gain 是 undefined 就再擲一次 —— 銷毀中斷，舊播放器收不掉、
   新播放器接不上：頁面停在舊影片、畫面全黑、怎麼點都沒反應（2026-12-16 實測重現）。

   解法：在 MAIN world 攔截 createMediaElementSource。只有「原本就會擲例外」的情況才改成
   回一個靜音的 GainNode（gain = 0）給網站使用：
     - 網站自己的音訊圖因此可以正常建立、正常銷毀，播放器不會卡死。
     - 網站拿到的是靜音，所以它自己的音量正規化不會和本擴充互相打架；真正的聲音仍然由
       本擴充的圖輸出（目標響度由使用者掌控）。
   其他任何錯誤都照原樣往外拋，不掩蓋真正的問題。
   ────────────────────────────────────────────────────────────── */
(() => {
  if (globalThis.__alMainPatched) return;
  globalThis.__alMainPatched = true;

  const protos = [
    globalThis.AudioContext && globalThis.AudioContext.prototype,
    globalThis.webkitAudioContext && globalThis.webkitAudioContext.prototype
  ];

  for (const proto of protos) {
    if (!proto || proto.__alPatched) continue;
    const orig = proto.createMediaElementSource;
    if (typeof orig !== 'function') continue;
    proto.__alPatched = true;

    proto.createMediaElementSource = function createMediaElementSource(el) {
      try {
        return orig.call(this, el);
      } catch (err) {
        if (!err || err.name !== 'InvalidStateError') throw err;
        // 這個元素已經被別的 MediaElementSource 接走了（通常就是本擴充）。
        // 給網站一個同 context 的靜音節點，讓它的音訊圖能建立也能銷毀。
        const dummy = this.createGain();
        dummy.gain.value = 0;
        dummy.__autoLoudnessSilent = true;
        try { console.debug('[AutoLoudness] 網站重複接管同一個媒體元素 → 使用靜音替代節點（避免播放器卡死）'); } catch {}
        return dummy;
      }
    };
  }
})();
