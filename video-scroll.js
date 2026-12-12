/*!
 * video-scroll.js — lecture d'une <video> pilotée par le scroll (sans dépendance)
 *
 * Principe :
 *   scroll → progression 0..1 → position cible (en images) → lissage temporel
 *   → UN SEUL seek à la fois, sur une image entière.
 *
 * États exposés via [data-state] sur la scène : loading | ready | static | error
 */
(() => {
  'use strict';

  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

  // Safari/iOS (WebKit) a besoin d'un petit play()/pause() pour "réveiller" le décodeur.
  const ua = navigator.userAgent;
  const IS_WEBKIT = /iP(hone|ad|od)/.test(ua) || (/Safari/.test(ua) && !/Chrome|Chromium|Android/.test(ua));

  class VideoScrubber {
    /**
     * @param {object}      o
     * @param {HTMLElement} o.stage      conteneur fixe (reçoit data-state et --scrub-load)
     * @param {HTMLVideoElement} o.video
     * @param {HTMLElement} o.range      élément dont la hauteur = distance de scroll de la vidéo
     * @param {number}      [o.fps=24]   cadence réelle de la vidéo
     * @param {number}      [o.smoothing=0.14]  constante de temps du lissage en secondes (0 = aucun)
     * @param {'blob'|'native'} [o.preload='blob']  'blob' = télécharge tout le fichier avant de scrubber
     * @param {number}      [o.maxBlobMB=150]   au-delà, bascule sur le chargement natif
     */
    constructor({ stage, video, range, fps = 24, smoothing = 0.14, preload = 'blob', maxBlobMB = 150 }) {
      this.stage = stage;
      this.video = video;
      this.range = range;
      this.fps = fps;
      this.smoothing = smoothing;
      this.preload = preload;
      this.maxBlobBytes = maxBlobMB * 1024 * 1024;

      this.lastFrame = 0;      // index de la dernière image
      this.pos = 0;            // position lissée (en images, décimale)
      this.shownFrame = -1;    // dernière image demandée au décodeur
      this.rangeTop = 0;       // début / longueur de la plage de scroll (px, document)
      this.rangeHeight = 1;
      this.ready = false;
      this.destroyed = false;
      this.dirty = true;       // true = il faut re-mesurer la plage
      this.raf = 0;
      this.lastTs = 0;
      this.objectUrl = null;
      this.abort = new AbortController();
      this.ro = null;
    }

    /* ---------- Cycle de vie ---------- */

    init() {
      const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
      const saveData = navigator.connection && navigator.connection.saveData;
      if (reduceMotion || saveData) return this._setState('static'); // poster seul, rien à télécharger

      const v = this.video;
      v.muted = true;
      v.playsInline = true;
      v.preload = 'auto';

      // Un seul scroll passif ; on ne fait aucun calcul dedans, juste planifier une frame.
      addEventListener('scroll', this._schedule, { passive: true });
      addEventListener('pageshow', this._onPageShow);
      v.addEventListener('error', this._onError);

      // Remplace resize/orientationchange : réagit à tout changement de taille de la plage ou de la page.
      this.ro = new ResizeObserver(this._onResize);
      this.ro.observe(this.range);
      this.ro.observe(document.documentElement);

      this._load();
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      cancelAnimationFrame(this.raf);
      this.abort.abort();                              // stoppe un téléchargement en cours
      removeEventListener('scroll', this._schedule);
      removeEventListener('pageshow', this._onPageShow);
      this.video.removeEventListener('error', this._onError);
      this.video.removeEventListener('progress', this._onNativeProgress);
      this.ro && this.ro.disconnect();
      this.video.removeAttribute('src');               // libère le décodeur...
      this.video.load();
      if (this.objectUrl) URL.revokeObjectURL(this.objectUrl); // ...puis le Blob en mémoire
      this.objectUrl = null;
    }

    /* ---------- Chargement / mise en mémoire tampon ---------- */

    _pickSource() {
      const d = this.video.dataset;
      const useSmall = d.srcSmall && matchMedia(d.smallMedia || '(max-width: 800px)').matches;
      return useSmall ? d.srcSmall : d.src;
    }

    async _load() {
      const v = this.video;
      const src = this._pickSource();
      if (!src) return this._setState('error');

      v.addEventListener('loadedmetadata', this._onMetadata, { once: true });
      v.addEventListener('loadeddata', this._onLoadedData, { once: true });

      if (this.preload === 'blob') {
        try {
          this.objectUrl = await this._fetchBlobUrl(src);
          if (this.destroyed) return URL.revokeObjectURL(this.objectUrl);
          v.src = this.objectUrl;
        } catch (err) {
          if (this.destroyed || err.name === 'AbortError') return;
          v.src = src; // repli natif : file://, CORS, fichier trop gros, réseau capricieux…
        }
      } else {
        v.src = src;
        v.addEventListener('progress', this._onNativeProgress);
      }
      v.load();
    }

    /** Télécharge tout le fichier en mémoire : les seeks deviennent instantanés (aucune requête Range). */
    async _fetchBlobUrl(src) {
      const res = await fetch(src, { signal: this.abort.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);

      const total = Number(res.headers.get('content-length')) || 0;
      if (total > this.maxBlobBytes) {
        res.body && res.body.cancel();
        throw new Error('fichier trop volumineux pour le mode blob');
      }

      const type = res.headers.get('content-type') || (/\.webm(\?|$)/i.test(src) ? 'video/webm' : 'video/mp4');
      if (!res.body || !total) return URL.createObjectURL(await res.blob());

      const reader = res.body.getReader();
      const chunks = [];
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length;
        this._setLoad(received / total);
      }
      return URL.createObjectURL(new Blob(chunks, { type }));
    }

    _onNativeProgress = () => {
      const b = this.video.buffered, d = this.video.duration;
      if (b.length && d > 0) this._setLoad(b.end(b.length - 1) / d);
    };

    _onMetadata = () => {
      const d = this.video.duration;
      if (!Number.isFinite(d) || d <= 0) return this._onError();
      this.lastFrame = Math.max(Math.round(d * this.fps) - 1, 0);
    };

    _onLoadedData = () => {
      if (this.destroyed || this.ready) return;
      this.ready = true;
      this._setLoad(1);
      this._setState('ready');

      if (IS_WEBKIT) {
        const p = this.video.play();
        p && p.then(() => { this.video.pause(); this.shownFrame = -1; this._schedule(); }).catch(() => {});
      }

      this._measure();
      this.pos = this._progress() * this.lastFrame; // pas d'animation 0 → position si la page est restaurée en milieu de scroll
      this._schedule();
    };

    _onError = () => {
      this.ready = false;
      cancelAnimationFrame(this.raf);
      this.raf = 0;
      this._setState('error'); // le poster reste affiché
    };

    /* ---------- Mesure & progression ---------- */

    _measure() {
      const rect = this.range.getBoundingClientRect();
      this.rangeTop = rect.top + scrollY;
      this.rangeHeight = Math.max(rect.height, 1);
      this.dirty = false;
    }

    _progress() {
      return clamp((scrollY - this.rangeTop) / this.rangeHeight, 0, 1);
    }

    _onResize = () => { this.dirty = true; this._schedule(); };
    _onPageShow = (e) => { if (e.persisted) { this.dirty = true; this.shownFrame = -1; this._schedule(); } };

    /* ---------- Boucle d'animation (ne tourne QUE si quelque chose bouge) ---------- */

    _schedule = () => {
      if (!this.raf && !this.destroyed) this.raf = requestAnimationFrame(this._tick);
    };

    _tick = (ts) => {
      this.raf = 0;
      if (!this.ready || this.destroyed) return;
      if (this.dirty) this._measure();

      // Lissage exponentiel indépendant de la fréquence d'écran (60/120/144 Hz donnent le même rendu).
      const dt = this.lastTs ? Math.min((ts - this.lastTs) / 1000, 0.1) : 1 / 60;
      this.lastTs = ts;
      const target = this._progress() * this.lastFrame;
      const k = this.smoothing > 0 ? 1 - Math.exp(-dt / this.smoothing) : 1;
      this.pos += (target - this.pos) * k;
      if (Math.abs(target - this.pos) < 0.05) this.pos = target; // fin de course : on se cale

      // Seek sur une image ENTIÈRE, et seulement si le précédent est terminé :
      // les positions intermédiaires sont sautées au lieu de s'empiler (cause des saccades en haute qualité).
      const v = this.video;
      const frame = clamp(Math.round(this.pos), 0, this.lastFrame);
      if (frame !== this.shownFrame && !v.seeking) {
        v.currentTime = (frame + 0.5) / this.fps; // milieu d'image : évite d'afficher l'image précédente
        this.shownFrame = frame;
      }

      const settled = this.pos === target && frame === this.shownFrame && !v.seeking;
      if (settled) this.lastTs = 0; else this._schedule(); // au repos : plus aucune frame planifiée
    };

    /* ---------- Utilitaires d'état ---------- */

    _setState(s) { this.stage.dataset.state = s; }
    _setLoad(r) { this.stage.style.setProperty('--scrub-load', clamp(r, 0, 1).toFixed(3)); }
  }

  /* ---------- Démarrage automatique ---------- */
  const stage = document.querySelector('[data-scrub-stage]');
  const video = stage && stage.querySelector('video');
  const range = document.querySelector('[data-scrub-range]');
  if (!video || !range) return;

  const scrubber = new VideoScrubber({
    stage, video, range,
    fps: parseFloat(video.dataset.fps) || 24,
    smoothing: video.dataset.smoothing !== undefined ? parseFloat(video.dataset.smoothing) : undefined,
    preload: video.dataset.preload || 'blob',
  });
  scrubber.init();

  // Pas de destroy si la page part en cache arrière/avant (bfcache) : elle sera réutilisée.
  addEventListener('pagehide', (e) => { if (!e.persisted) scrubber.destroy(); });

  window.VideoScrubber = VideoScrubber;
  window.videoScrubber = scrubber;
})();
