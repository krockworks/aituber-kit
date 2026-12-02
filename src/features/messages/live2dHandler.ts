import { logger } from '@/lib/logger'
import { Talk } from './messages'
import homeStore from '@/features/stores/home'
import settingsStore from '@/features/stores/settings'
import type { PlaybackObserver } from './characterRenderer'

export class Live2DHandler {
  private static idleMotionInterval: NodeJS.Timeout | null = null // インターバルIDを保持
  private static lipSyncCleanup: (() => void) | null = null

  // ライブラリ内蔵のリップシンク（WebAudioアナライザ依存）が iOS Safari で
  // 動作しないため、デコード済み音声の音量エンベロープから口を直接駆動する。
  // モデルの beforeModelUpdate（内蔵リップシンク適用後・描画直前）で
  // ParamMouthOpenY を上書きするので、競合なく確実に反映される。
  private static startEnvelopeLipSync(
    live2dViewer: any,
    decodedAudio: AudioBuffer
  ) {
    this.stopEnvelopeLipSync()
    const internalModel = live2dViewer?.internalModel
    const coreModel = internalModel?.coreModel
    if (!internalModel || !coreModel) return

    // 50ms ごとの RMS エンベロープを計算
    const sampleRate = decodedAudio.sampleRate
    const windowSize = Math.floor(sampleRate / 20)
    const channels: Float32Array[] = []
    for (let c = 0; c < decodedAudio.numberOfChannels; c++) {
      channels.push(decodedAudio.getChannelData(c))
    }
    const frameCount = Math.max(1, Math.floor(decodedAudio.length / windowSize))
    const envelope = new Float32Array(frameCount)
    for (let f = 0; f < frameCount; f++) {
      let sum = 0
      const start = f * windowSize
      for (let i = 0; i < windowSize; i++) {
        let v = 0
        for (const ch of channels) v += ch[start + i] / channels.length
        sum += v * v
      }
      const rms = Math.sqrt(sum / windowSize)
      envelope[f] = Math.min(1, Math.max(0, (rms - 0.015) * 3.2))
    }
    // ちらつき防止のスムージング（リリースを緩やかに）
    for (let f = 1; f < frameCount; f++) {
      envelope[f] = Math.max(envelope[f], envelope[f - 1] * 0.65)
    }

    const lipSyncIds: string[] =
      internalModel.motionManager?.lipSyncIds?.length > 0
        ? internalModel.motionManager.lipSyncIds
        : ['ParamMouthOpenY']
    // 音声がほぼ無音（TTS失敗時のダミー音声など）の場合は、
    // 音量ではなく「話しているように見える」口の動きにする
    let maxEnvelope = 0
    for (let f = 0; f < envelope.length; f++) {
      if (envelope[f] > maxEnvelope) maxEnvelope = envelope[f]
    }
    const silentMode = maxEnvelope < 0.01
    let flapTarget = 0
    let flapCurrent = 0
    let flapNextChange = 0
    const startedAt = performance.now()
    const onBeforeUpdate = () => {
      let value: number
      if (silentMode) {
        const nowMs = performance.now()
        if (nowMs >= flapNextChange) {
          flapTarget =
            Math.random() < 0.3 ? 0 : 0.25 + Math.random() * 0.75
          flapNextChange = nowMs + 80 + Math.random() * 90
        }
        flapCurrent += (flapTarget - flapCurrent) * 0.4
        value = flapCurrent
      } else {
        const t = (performance.now() - startedAt) / 1000
        const idx = Math.floor(t * 20)
        value = idx < envelope.length ? envelope[idx] : 0
      }
      try {
        for (const id of lipSyncIds) {
          coreModel.setParameterValueById(id, value)
        }
      } catch {
        // モデル破棄時などは無視
      }
    }
    internalModel.on('beforeModelUpdate', onBeforeUpdate)
    this.lipSyncCleanup = () => {
      try {
        internalModel.off('beforeModelUpdate', onBeforeUpdate)
        for (const id of lipSyncIds) {
          coreModel.setParameterValueById(id, 0)
        }
      } catch {
        // 無視
      }
    }
  }

  private static stopEnvelopeLipSync() {
    if (this.lipSyncCleanup) {
      this.lipSyncCleanup()
      this.lipSyncCleanup = null
    }
  }

  static async speak(
    audioBuffer: ArrayBuffer,
    talk: Talk,
    isNeedDecode: boolean = true,
    observer?: PlaybackObserver
  ) {
    const hs = homeStore.getState()
    const ss = settingsStore.getState()
    const live2dViewer = hs.live2dViewer
    if (!live2dViewer) return

    let expression: string | undefined
    let motion: string | undefined
    switch (talk.emotion) {
      case 'neutral':
        expression =
          ss.neutralEmotions[
            Math.floor(Math.random() * ss.neutralEmotions.length)
          ]
        motion = ss.neutralMotionGroup
        break
      case 'happy':
        expression =
          ss.happyEmotions[Math.floor(Math.random() * ss.happyEmotions.length)]
        motion = ss.happyMotionGroup
        break
      case 'sad':
        expression =
          ss.sadEmotions[Math.floor(Math.random() * ss.sadEmotions.length)]
        motion = ss.sadMotionGroup
        break
      case 'angry':
        expression =
          ss.angryEmotions[Math.floor(Math.random() * ss.angryEmotions.length)]
        motion = ss.angryMotionGroup
        break
      case 'relaxed':
        expression =
          ss.relaxedEmotions[
            Math.floor(Math.random() * ss.relaxedEmotions.length)
          ]
        motion = ss.relaxedMotionGroup
        break
      case 'surprised':
        expression =
          ss.surprisedEmotions[
            Math.floor(Math.random() * ss.surprisedEmotions.length)
          ]
        motion = ss.surprisedMotionGroup
    }

    // AudioContextの作成
    const audioContext = new AudioContext()
    let decodedAudio: AudioBuffer

    if (isNeedDecode) {
      // 圧縮音声の場合
      decodedAudio = await audioContext.decodeAudioData(audioBuffer)
    } else {
      // PCM16形式の場合
      const pcmData = new Int16Array(audioBuffer)
      const floatData = new Float32Array(pcmData.length)
      for (let i = 0; i < pcmData.length; i++) {
        floatData[i] =
          pcmData[i] < 0 ? pcmData[i] / 32768.0 : pcmData[i] / 32767.0
      }
      decodedAudio = audioContext.createBuffer(1, floatData.length, 24000) // sampleRateは必要に応じて調整
      decodedAudio.getChannelData(0).set(floatData)
    }

    // デコードされた音声データをBlobに変換
    const offlineContext = new OfflineAudioContext(
      decodedAudio.numberOfChannels,
      decodedAudio.length,
      decodedAudio.sampleRate
    )
    const source = offlineContext.createBufferSource()
    source.buffer = decodedAudio
    source.connect(offlineContext.destination)
    source.start()

    const renderedBuffer = await offlineContext.startRendering()
    const audioBlob = await new Blob([this.audioBufferToWav(renderedBuffer)], {
      type: 'audio/wav',
    })
    const audioUrl = URL.createObjectURL(audioBlob)

    // Live2Dモデルの表情を設定
    if (expression) {
      live2dViewer.expression(expression)
    }
    if (motion) {
      Live2DHandler.stopIdleMotion()
      live2dViewer.motion(motion, undefined, 3)
    }

    // live2dViewer.speak の onFinish コールバックを利用して音声再生完了を検知
    // StopSpeaking で強制停止された場合 onFinish が呼び出されず Promise が未解決のまま
    // 次の再生がブロックされる問題を回避するため、タイムアウトでフォールバック解決を追加
    await new Promise<void>((resolve) => {
      let resolved = false

      const finish = () => {
        if (resolved) return
        resolved = true
        Live2DHandler.stopEnvelopeLipSync()
        resolve()
        URL.revokeObjectURL(audioUrl)
      }

      // 音量エンベロープによる口パク駆動を開始（内蔵リップシンクの代替）
      Live2DHandler.startEnvelopeLipSync(live2dViewer, decodedAudio)

      // ライブラリ経由の終了通知
      live2dViewer.speak(audioUrl, {
        volume: 1.0,
        expression,
        resetExpression: true,
        onFinish: finish,
        onError: (e: Error) => {
          logger.error('speak error:', e)
          finish()
        },
      })
      observer?.onPlaybackStart?.()

      // フォールバック: 音声の理論上の再生時間 + 1 秒で強制解決
      const fallbackTimeout = (decodedAudio.duration || 0) * 1000 + 1000
      setTimeout(finish, fallbackTimeout)
    })
  }

  static async stopSpeaking() {
    Live2DHandler.stopEnvelopeLipSync()
    const hs = homeStore.getState()
    const live2dViewer = hs.live2dViewer
    if (!live2dViewer) return
    live2dViewer.stopSpeaking()
  }

  static async resetToIdle() {
    // インターバルを停止
    Live2DHandler.stopIdleMotion()

    const hs = homeStore.getState()
    const ss = settingsStore.getState()
    const live2dViewer = hs.live2dViewer
    if (!live2dViewer) return

    // Live2Dモデル以外の場合は早期リターン
    if (ss.modelType !== 'live2d') return

    const idleMotion = ss.idleMotionGroup || 'Idle'
    live2dViewer.motion(idleMotion)
    const expression =
      ss.neutralEmotions[Math.floor(Math.random() * ss.neutralEmotions.length)]
    if (expression) {
      live2dViewer.expression(expression)
    }

    // 5秒ごとのアイドルモーション再生を開始
    Live2DHandler.startIdleMotion(idleMotion)
  }

  // アイドルモーションのインターバル開始
  private static startIdleMotion(idleMotion: string) {
    const ss = settingsStore.getState()
    if (ss.modelType !== 'live2d') return

    this.idleMotionInterval = setInterval(() => {
      const currentSs = settingsStore.getState()
      if (currentSs.modelType !== 'live2d') {
        this.stopIdleMotion()
        return
      }

      const hs = homeStore.getState()
      const viewer = hs.live2dViewer

      // Viewerが存在しない、または破棄済みの場合はインターバルを停止
      if (!viewer || viewer.destroyed) {
        this.stopIdleMotion()
        return
      }

      try {
        viewer.motion(idleMotion)
      } catch (error) {
        logger.error('Idle motion failed:', error)
        this.stopIdleMotion()
      }
    }, 5000)
  }

  // アイドルモーションのインターバル停止
  private static stopIdleMotion() {
    if (this.idleMotionInterval) {
      clearInterval(this.idleMotionInterval)
      this.idleMotionInterval = null
    }
  }

  // WAVファイルフォーマットに変換するヘルパー関数
  private static audioBufferToWav(buffer: AudioBuffer): ArrayBuffer {
    const numOfChan = buffer.numberOfChannels
    const length = buffer.length * numOfChan * 2
    const buffer2 = new ArrayBuffer(44 + length)
    const view = new DataView(buffer2)
    const channels = []
    let sample
    let offset = 0
    let pos = 0

    // WAVヘッダーの作成
    setUint32(0x46464952) // "RIFF"
    setUint32(36 + length) // file length
    setUint32(0x45564157) // "WAVE"
    setUint32(0x20746d66) // "fmt "
    setUint32(16) // section length
    setUint16(1) // PCM
    setUint16(numOfChan)
    setUint32(buffer.sampleRate)
    setUint32(buffer.sampleRate * 2 * numOfChan) // byte rate
    setUint16(numOfChan * 2) // block align
    setUint16(16) // bits per sample
    setUint32(0x61746164) // "data"
    setUint32(length)

    // チャンネルデータの取得
    for (let i = 0; i < buffer.numberOfChannels; i++) {
      channels.push(buffer.getChannelData(i))
    }

    // インターリーブ
    while (pos < buffer.length) {
      for (let i = 0; i < numOfChan; i++) {
        sample = Math.max(-1, Math.min(1, channels[i][pos]))
        sample = (0.5 + sample < 0 ? sample * 32768 : sample * 32767) | 0
        view.setInt16(44 + offset, sample, true)
        offset += 2
      }
      pos++
    }

    function setUint16(data: number) {
      view.setUint16(pos, data, true)
      pos += 2
    }

    function setUint32(data: number) {
      view.setUint32(pos, data, true)
      pos += 4
    }

    return buffer2
  }
}
