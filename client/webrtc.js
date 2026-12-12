import { ErrorDisplay } from './error-display.js'

export function WebRTC (connection) {
  const video = document.getElementById('video')
  const display = new ErrorDisplay()
  let peer
  let candidates = []
  let sendLocalCandidates
  let messages = Promise.resolve()

  this.handle = raw => {
    const event = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!peer && event.type === 'offer') this.start()
    const current = peer
    if (!current) return
    messages = messages.then(async () => {
      if (peer !== current) return
      if (event.type === 'offer') {
        await current.setRemoteDescription({ type: 'offer', sdp: event.sdp })
        const answer = await current.createAnswer()
        await current.setLocalDescription(answer)
        if (peer !== current) return
        connection.send(JSON.stringify({ webrtc_event: current.localDescription }))
        sendLocalCandidates()
        for (const candidate of candidates) await current.addIceCandidate(candidate)
        candidates = []
      } else if (event.type === 'answer' && current.signalingState === 'have-local-offer') {
        await current.setRemoteDescription({ type: 'answer', sdp: event.sdp })
        for (const candidate of candidates) await current.addIceCandidate(candidate)
        candidates = []
      } else if (event.type === 'candidate') {
        const candidate = { candidate: event.candidate, sdpMid: event.id, sdpMLineIndex: event.label }
        if (current.remoteDescription && current.signalingState !== 'have-local-offer') await current.addIceCandidate(candidate)
        else candidates.push(candidate)
      } else if (event.type === 'bye') this.stop()
    }).catch(error => {
      if (peer === current) display.set('WebRTC 协商失败 · ' + error.message)
    })
  }

  this.reconnect = sdp => {
    this.stop()
    this.start()
    const current = peer
    messages = messages.then(async () => {
      if (peer !== current) return
      // Seed the new peer with the original media section order and IDs.
      await current.setRemoteDescription({ type: 'offer', sdp })
      await current.setLocalDescription(await current.createAnswer())
      if (peer !== current) return
      const offer = await current.createOffer({ iceRestart: true })
      await current.setLocalDescription(offer)
      if (peer !== current) return
      connection.send(JSON.stringify({ webrtc_event: current.localDescription }))
      sendLocalCandidates()
    }).catch(error => {
      if (peer === current) display.set('视频重新协商失败 · ' + error.message)
    })
  }

  this.start = () => {
    if (peer) return
    const current = new RTCPeerConnection()
    peer = current
    const outgoing = []
    let answerSent = false
    const sendCandidate = candidate => {
      const sdp = current.localDescription?.sdp || ''
      if (candidate.usernameFragment && !sdp.split(/\r?\n/).includes('a=ice-ufrag:' + candidate.usernameFragment)) return
      connection.send(JSON.stringify({ webrtc_event: {
        type: 'candidate', id: candidate.sdpMid, label: candidate.sdpMLineIndex, candidate: candidate.candidate
      } }))
    }
    current.addEventListener('icecandidate', ({ candidate }) => {
      if (!candidate || peer !== current) return
      if (answerSent) sendCandidate(candidate)
      else outgoing.push(candidate)
    })
    sendLocalCandidates = () => {
      answerSent = true
      outgoing.splice(0).forEach(sendCandidate)
    }
    current.ontrack = event => {
      if (peer !== current) return
      if (event.streams[0]) video.srcObject = event.streams[0]
      else {
        if (!video.srcObject) video.srcObject = new MediaStream()
        video.srcObject.addTrack(event.track)
      }
    }
    current.onconnectionstatechange = () => {
      if (peer === current && current.connectionState === 'failed') {
        display.set('实时画面连接失败 · 请检查电脑和手机是否在同一 Wi-Fi')
      }
    }
  }

  this.stop = () => {
    peer?.close()
    peer = undefined
    candidates = []
    video.srcObject = null
  }
}