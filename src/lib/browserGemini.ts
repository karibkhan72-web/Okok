/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/
// WebRTC-only Live Interactions API (iAPI) transport (`RTCPeerConnection` + `events`
// RTCDataChannel, signaled via server.js `POST /api/live/webrtc/start`).

import type { RoundConfig, Speaker } from '../types';
import { canOpenKeyPicker, isApiKeyError } from './aistudioKey';
import {
  buildInteractionDisconnectEvent,
  createLiveEventNormalizer,
  decodeLiveSocketMessage,
  LIVE_HANDSHAKE_TIMEOUT_MS,
} from './mixtapeLive';
import { DEFAULT_VOICE } from './prompts';

export interface LiveTransportHandle {
  sendAudio: (base64Pcm16: string) => void;
  sendAudioStreamEnd: () => void;
  sendContext: (text: string) => void;
  close: () => void;
}

export interface BrowserLiveCallbacks {
  micTrack: MediaStreamTrack | null;
  onRemoteStream?: (stream: MediaStream) => void;
  onReady: () => void;
  onAudio: (base64Pcm24k: string) => void;
  onTranscript: (speaker: Speaker, text: string) => void;
  onInterrupted: () => void;
  onTurnComplete?: () => void;
  onError: (err: unknown, message: string, code?: string) => void;
  onClose: () => void;
}

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

export function createBrowserLiveTransport(
  config: RoundConfig,
  isReconnect: boolean,
  callbacks: BrowserLiveCallbacks,
): LiveTransportHandle {
  let closed = false;
  let sessionReady = false;
  let pc: RTCPeerConnection | null = null;
  let channels: RTCDataChannel[] = [];
  let handshakeTimer: number | null = null;
  const remoteStream = new MediaStream();

  const clearHandshakeTimer = () => {
    if (handshakeTimer !== null) {
      window.clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
  };

  const cleanupPeer = (sendDisconnect: boolean) => {
    clearHandshakeTimer();
    sessionReady = false;
    if (sendDisconnect) {
      const ch = channels.find((c) => c.readyState === 'open');
      if (ch) {
        try {
          ch.send(JSON.stringify(buildInteractionDisconnectEvent()));
        } catch {
          // Ignore teardown send errors.
        }
      }
    }
    const existingChannels = channels;
    channels = [];
    for (const ch of existingChannels) {
      ch.onopen = null;
      ch.onmessage = null;
      ch.onerror = null;
      ch.onclose = null;
      try {
        ch.close();
      } catch {
        // Ignore teardown errors.
      }
    }
    const activePc = pc;
    pc = null;
    if (activePc) {
      activePc.ontrack = null;
      activePc.ondatachannel = null;
      activePc.onconnectionstatechange = null;
      try {
        activePc.close();
      } catch {
        // Ignore teardown errors.
      }
    }
  };

  const normalizer = createLiveEventNormalizer({
    onReady() {
      if (closed || sessionReady) return;
      clearHandshakeTimer();
      sessionReady = true;
      callbacks.onReady();
    },
    onAudio(base64Pcm24k) {
      if (closed) return;
      callbacks.onAudio(base64Pcm24k);
    },
    onUserTranscript(text) {
      if (closed) return;
      callbacks.onTranscript('YOU', text);
    },
    onModelTranscript(text) {
      if (closed) return;
      callbacks.onTranscript('GEMINI', text);
    },
    onInterrupted() {
      if (closed) return;
      callbacks.onInterrupted();
    },
    onTurnComplete() {
      if (closed) return;
      callbacks.onTurnComplete?.();
    },
    onError(err) {
      if (closed) return;
      clearHandshakeTimer();
      const keyErr = canOpenKeyPicker() && isApiKeyError(err);
      callbacks.onError(
        err,
        keyErr
          ? 'API key error or missing early-access permission for this live model. Check GEMINI_API_KEY and try again.'
          : 'Unable to continue the live session. Try again.',
        keyErr ? 'API_KEY_ERROR' : undefined,
      );
    },
    onCompleted() {
      if (closed) return;
      closed = true;
      cleanupPeer(false);
      callbacks.onClose();
    },
  });

  const promoteChannel = (ch: RTCDataChannel, label: 'client' | 'server') => {
    channels = channels.filter((c) => c !== ch);
    if (label === 'server') {
      channels.unshift(ch);
    } else {
      channels.push(ch);
    }
  };

  const attachChannel = (ch: RTCDataChannel, label: 'client' | 'server') => {
    ch.binaryType = 'arraybuffer';
    ch.onopen = () => {
      if (closed) return;
      promoteChannel(ch, label);
    };
    ch.onmessage = (event: MessageEvent) => {
      if (closed) return;
      const raw = event.data;
      if (typeof raw === 'string') {
        try {
          normalizer.handleEvent(JSON.parse(raw));
        } catch {
          // Ignore malformed wire frames.
        }
        return;
      }
      void decodeLiveSocketMessage(raw).then((decoded) => {
        if (closed || !decoded) return;
        try {
          normalizer.handleEvent(JSON.parse(decoded));
        } catch {
          // Ignore malformed wire frames.
        }
      });
    };
    ch.onclose = () => {
      if (closed) return;
      if (channels.some((c) => c.readyState === 'open')) return;
      closed = true;
      cleanupPeer(false);
      callbacks.onClose();
    };
    promoteChannel(ch, label);
  };

  void (async () => {
    try {
      // Yield a microtask so callers finish assigning the returned handle before any sync error fires.
      await Promise.resolve();
      if (closed) return;
      const peer = new RTCPeerConnection({
        bundlePolicy: 'max-bundle',
        iceServers: ICE_SERVERS,
      });
      pc = peer;

      handshakeTimer = window.setTimeout(() => {
        if (closed || sessionReady || pc !== peer) return;
        closed = true;
        cleanupPeer(false);
        callbacks.onError(
          new Error('Live WebRTC handshake timed out.'),
          'Timed out starting the live WebRTC session. Try again.',
        );
      }, LIVE_HANDSHAKE_TIMEOUT_MS);

      peer.ontrack = (ev) => {
        if (closed || pc !== peer) return;
        if (!remoteStream.getTracks().some((t) => t.id === ev.track.id)) {
          remoteStream.addTrack(ev.track);
        }
        callbacks.onRemoteStream?.(remoteStream);
      };

      peer.onconnectionstatechange = () => {
        if (closed || pc !== peer) return;
        if (peer.connectionState === 'failed' || peer.connectionState === 'closed') {
          closed = true;
          cleanupPeer(false);
          callbacks.onClose();
        }
      };

      if (callbacks.micTrack) {
        const sender = peer.addTrack(callbacks.micTrack);
        const tr = peer.getTransceivers().find((t) => t.sender === sender);
        if (tr) tr.direction = 'sendrecv';
      } else {
        peer.addTransceiver('audio', { direction: 'sendrecv' });
      }

      attachChannel(peer.createDataChannel('events', { ordered: true }), 'client');
      peer.ondatachannel = (ev) => {
        if (!closed && pc === peer) attachChannel(ev.channel, 'server');
      };

      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      const offerSdp = offer.sdp || peer.localDescription?.sdp || '';
      if (!offerSdp) {
        throw new Error('Browser produced an empty WebRTC SDP offer.');
      }
      if (closed || pc !== peer) return;

      const resp = await fetch('/api/live/webrtc/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: config.topic,
          userStance: config.userStance,
          geminiStance: config.geminiStance,
          voiceName: config.voiceName || DEFAULT_VOICE,
          isReconnect,
          offerSdp,
        }),
      });
      const contentType = resp.headers.get('content-type') || '';
      const data = (contentType.includes('application/json')
        ? await resp.json().catch(() => null)
        : null) as
        | { ok?: boolean; answerSdp?: string; error?: string; code?: string }
        | null;

      if (closed || pc !== peer) return;
      if (!resp.ok || !data?.answerSdp) {
        const code = canOpenKeyPicker() ? data?.code : undefined;
        const message = data?.error || 'Unable to start the live WebRTC session. Try again.';
        closed = true;
        cleanupPeer(false);
        callbacks.onError(new Error(message), message, code);
        return;
      }

      await peer.setRemoteDescription({ type: 'answer', sdp: data.answerSdp });
    } catch (err) {
      if (closed) return;
      closed = true;
      cleanupPeer(false);
      const detail = String((err as Error)?.message || 'Unable to connect to live WebRTC session.');
      callbacks.onError(err, detail);
    }
  })();

  return {
    sendAudio() {
      // Audio flows directly over the negotiated WebRTC RTP track.
    },
    sendAudioStreamEnd() {
      // Intentional no-op on full-duplex Gemini Live Duplex WebRTC.
    },
    sendContext() {
      // Turnless `models/gemini-live-duplex-1` rejects mid-stream `interaction.update` with 1007.
    },
    close() {
      if (closed) return;
      closed = true;
      cleanupPeer(true);
    },
  };
}
