import { addAgentPanel } from './panel.js'
import { Connection } from './connection.js'
import { Keyboard } from './keyboard.js'
import { BotMessageHandler } from './bot-message-handler.js'

const connection = new Connection()
const keyboard = new Keyboard()
const botMessageHandler = new BotMessageHandler(connection)
const agent = addAgentPanel(connection.agent)
const stop = () => {
  agent.stop()
  connection.send(JSON.stringify({ stop: true }))
}

connection.start(message => {
  if (message.codexStatus) agent.connectionStatus(message.codexStatus)
  if (message.robotConnected === false || message.status?.VIDEO_COMMAND === 'STOP') {
    agent.stop('等待车载实时画面', false)
  }
  if (message.robotConnected === false) botMessageHandler.handle({ VIDEO_COMMAND: 'STOP' })
  if (message.videoReconnect) botMessageHandler.reconnect(message.videoReconnect)
  if (message.status) botMessageHandler.handle(message.status)
})

keyboard.start(key => {
  if (['w', 'a', 's', 'd', 'Escape'].includes(key.key)) agent.stop('已切换到手动控制', false)
  connection.send(JSON.stringify({ KEYPRESS: key }))
}, stop)
window.addEventListener('blur', stop)
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stop()
})