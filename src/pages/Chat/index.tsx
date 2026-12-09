import { useState, useRef, useEffect, useCallback, useMemo, memo } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter'
import { oneDark } from 'react-syntax-highlighter/dist/esm/styles/prism'
import type { Components } from 'react-markdown'
import {
  SendHorizonal,
  Sparkles,
  Paperclip,
  Copy,
  CheckCheck,
  Wifi,
  WifiOff,
  RefreshCw,
  Activity,
  Trash2,
  Square,
  Download,
  Menu,
  Search,
  Plus,
  PanelLeft,
  Loader2,
  X,
  FileText,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { useWebSocket, type WsMessage, type WsStatus } from '@/hooks/useWebSocket'
import { useChatStore, truncateTitle } from '@/stores/chatStore'
import { deleteMessagesAPI, stopStreamAPI, type ChatMessage } from '@/api/chat'
import { uploadFile, cancelUploads, decryptFileId } from '@/api/files'
import { exportInstructionSets, ExportError } from '@/api/instruction'
import { toast } from 'sonner'
import type { ContextUsage, InstructionSetItem } from '@/types/api'
import ModeSelector from '@/components/common/ModeSelector'
import TestCaseView from '@/components/common/TestCaseCard'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu'
import NeuralNetworkIcon from '@/components/common/NeuralNetworkIcon'
import ChatAvatar from './ChatAvatar'
import BatchDeleteBar from '@/components/common/BatchDeleteBar'
import CommonDialog from '@/components/common/CommonDialog'
import UsagePopover from '@/components/common/UsagePopover'
import { Checkbox } from '@/components/ui/checkbox'
import { useSidebarContext } from '@/contexts/SidebarContext'
import styles from './index.module.css'

/* ===== 类型定义 ===== */

interface DisplayMessage {
  id: string
  role: 'user' | 'agent' | 'system'
  content: string
  timestamp: Date
  /** 关联的请求 UUID，用于按 request_id 删除一组问答 */
  requestId?: string
  /** 是否为 test 模式输出的测试用例 */
  isTestResult?: boolean
  /** 指令集列表（test 模式独有） */
  instructionSets?: InstructionSetItem[]
  /**
   * 本条用户消息携带的文件快照（发送那一刻从待发送 chip 拷下来的副本）。
   *
   * 仅存在于**当前页面内存**：后端 `chat` 表暂无附件字段、`/chat/messages` 也不回传，
   * 因此切换会话/刷新后附件卡会消失（服务端 attachments 落地后由历史接口回填）。
   * fileHash 为明文 64 位 hex，后续「点击预览」直接用它请求预览接口。
   */
  attachments?: ChatAttachment[]
}

/** 随消息发出的文件快照（与输入框的 UploadChip 解耦：chip 是草稿，本结构是已发送事实） */
interface ChatAttachment {
  /** 明文 file_id（64 位小写 hex）—— chat.send 的 file_ids 与后续预览都用它 */
  fileHash: string
  /** 展示用文件名（后端清洗后的名字） */
  name: string
  /** 字节数 */
  size: number
  /** 扩展名，不带点（docx / md） */
  ext: string
}

/** 待发送/已上传文件 chip（已对接 POST /files/upload） */
interface UploadChip {
  id: string
  name: string
  size: number
  /** 扩展名（后端回填，不带点） */
  ext: string
  status: 'uploading' | 'done' | 'error'
  errorMsg?: string
  /** 上传响应下发的**加密** file_id —— 仅用于 POST /files/cancel 删除服务端暂存 */
  fileId?: string
  /**
   * 解密后的**明文** file_id（64 位小写 hex，sha256 内容哈希）
   * —— chat.send 的 file_ids 字段携带此值（后端校验 64 位小写 hex）
   */
  fileHash?: string
  /** 后端返回的 TTL 过期时间戳（毫秒） */
  expiredAt?: number
}

/** 字节数 → 人类可读大小 */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 与后端白名单对齐：docx / md，大小 ≤ 10MB */
const ALLOWED_EXTENSIONS = ['docx', 'md']
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024

/** 回形针菜单的上传选项（可拓展：未来加"上传图片"等只需在此追加一项） */
interface UploadOption {
  key: string
  label: string
  accept: string
  hint: string
  icon: typeof FileText
}

const UPLOAD_OPTIONS: UploadOption[] = [
  {
    key: 'document',
    label: '上传文档',
    accept: '.docx,.md',
    hint: '支持 docx / md，≤10MB',
    icon: FileText,
  },
]

/** 把后端历史消息（ChatMessage[]）映射为前端展示消息（DisplayMessage[]） */
function mapHistoryToDisplay(
  history: ChatMessage[],
  sessionId: string,
  instructionSetsBySession: Record<string, InstructionSetItem[]>,
): DisplayMessage[] {
  const sessionSets = instructionSetsBySession[sessionId]
  return history.map((m, i) => ({
    id: `hist_${sessionId.slice(0, 8)}_${i}`,
    role: m.role === 'assistant' ? 'agent' : 'user',
    content: m.content,
    timestamp: new Date(m.c_time!),
    requestId: m.request_id,
    // 内容匹配测试用例格式且有指令集数据 → 关联渲染
    isTestResult: !!(sessionSets && m.role === 'assistant' && m.content.trim().startsWith('[')),
    instructionSets: sessionSets,
  }))
}

/* ===== Mock 回复池（兜底，WS 不通时使用） ===== */

const fallbackResponses = [
  '这是一个很好的问题！让我来详细为你解答。\n\n首先，我们需要理解这个概念的核心含义，它涉及到多个方面的知识。',
  '好的，我来帮你分析一下。\n\n根据最佳实践，这个问题可以从以下几个角度来考虑：\n1. **技术选型**\n2. **架构设计**\n3. **性能优化**',
  '很高兴能为你解答！\n\n这是一个经典的问题，我们可以通过以下步骤来系统性地解决：\n\n```\n1. 明确需求\n2. 设计方案\n3. 实现验证\n```',
]

/* ===== 工具函数 ===== */

let msgIdCounter = 1000

function generateId(): string {
  return `msg_${++msgIdCounter}`
}

function formatTime(date: Date): string {
  const now = new Date()
  const diff = now.getTime() - date.getTime()
  const minutes = Math.floor(diff / 60000)

  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`

  const h = date.getHours().toString().padStart(2, '0')
  const m = date.getMinutes().toString().padStart(2, '0')

  const yesterday = new Date(now)
  yesterday.setDate(yesterday.getDate() - 1)

  if (date.toDateString() === now.toDateString()) return `${h}:${m}`
  if (date.toDateString() === yesterday.toDateString()) return `昨天 ${h}:${m}`
  return `${date.getMonth() + 1}/${date.getDate()} ${h}:${m}`
}

function formatDateDivider(date: Date): string {
  const now = new Date()
  const yesterday = new Date(now)
  yesterday.setDate(yesterday.getDate() - 1)

  if (date.toDateString() === now.toDateString()) return '今天'
  if (date.toDateString() === yesterday.toDateString()) return '昨天'
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
}

/* ===== 状态配置 ===== */

const statusConfig: Record<
  WsStatus,
  { label: string; color: string; icon: typeof Wifi }
> = {
  connecting: {
    label: '连接中...',
    color: '#f59e0b',
    icon: RefreshCw,
  },
  connected: {
    label: '已连接',
    color: '#22c55e',
    icon: Wifi,
  },
  disconnected: {
    label: '未连接',
    color: '#ef4444',
    icon: WifiOff,
  },
  reconnecting: {
    label: '重连中...',
    color: '#f97316',
    icon: RefreshCw,
  },
}

/* ===== Markdown 渲染组件（支持代码高亮） ===== */

const markdownComponents: Components = {
  code({ className, children, ...props }) {
    const match = /language-(\w+)/.exec(className || '')
    const code = String(children).replace(/\n$/, '')

    if (match) {
      return (
        <SyntaxHighlighter
          style={oneDark}
          language={match[1]}
          PreTag="div"
          customStyle={{ margin: 0, borderRadius: 8, fontSize: 13 }}
        >
          {code}
        </SyntaxHighlighter>
      )
    }

    return (
      <code
        className={className}
        {...props}
        style={{
          background: 'rgba(0,0,0,0.06)',
          padding: '2px 6px',
          borderRadius: 4,
          fontSize: '0.9em',
        }}
      >
        {children}
      </code>
    )
  },
  pre({ children }) {
    return <div style={{ margin: '8px 0' }}>{children}</div>
  },
}

/* ===== 建议问题 ===== */

const suggestions = [
  '如何优化 React 应用性能？',
  '什么是微服务架构？',
  'Docker 和 Kubernetes 的区别',
  '如何设计高可用系统？',
  '前端工程化最佳实践',
  'Python 异步编程入门',
]

/* ===== 消息列表子组件 (React.memo 避免流式 chunk 导致全部消息重渲染) ===== */

interface MessageListProps {
  messages: DisplayMessage[]
  copiedId: string | null
  /** 已选中的消息 id 集合（用户提问 + AI 回复都在内），用于置灰/勾选 */
  selectedMessageIds: Set<string>
  onCopy: (text: string, id: string) => void
  /** 点击删除按钮 / 取消勾选 AI 回复时，切换整组问答的选中状态 */
  onToggleGroup: (requestId: string) => void
}

const MessageList = memo(function MessageList({
  messages,
  copiedId,
  selectedMessageIds,
  onCopy,
  onToggleGroup,
}: MessageListProps) {
  const elements: React.ReactNode[] = []
  let lastDate: string | null = null

  messages.forEach((msg, idx) => {
    const dateKey = msg.timestamp.toDateString()
    if (dateKey !== lastDate) {
      lastDate = dateKey
      elements.push(
        <div key={`date_${dateKey}`} className={styles.dateDivider}>
          <span className={styles.dateDividerText}>
            {formatDateDivider(msg.timestamp)}
          </span>
        </div>,
      )
    }

    const isFirstInGroup = idx === 0 || messages[idx - 1].role !== msg.role
    const isLastInGroup =
      idx === messages.length - 1 || messages[idx + 1].role !== msg.role

    if (msg.role === 'system') {
      elements.push(
        <div key={msg.id} className={styles.systemMessage}>
          <Activity size={12} />
          <span>{msg.content}</span>
        </div>,
      )
      return
    }

    const isSelected = selectedMessageIds.has(msg.id)

    const bubble = (
      <div key={msg.id} className={styles.messageGroup} {...(msg.role === 'user' ? { 'data-qmark': msg.id } : {})}>
        <div
          className={`${styles.messageRow} ${
            msg.role === 'user'
              ? styles.messageRowUser
              : styles.messageRowAgent
          }`}
        >
          <ChatAvatar role={msg.role} />
          <div className={styles.messageBody}>
            <div
              className={`${styles.messageBubble} ${
                msg.role === 'user'
                  ? styles.bubbleUser
                  : styles.bubbleAgent
              } ${
                isSelected
                  ? msg.role === 'user'
                    ? styles.bubbleUserSelected
                    : styles.bubbleAgentSelected
                  : ''
              }`}
            >
              {msg.role === 'user' ? (
                <>
                  {/* 已随本条消息发出的文件（快照）：输入框草稿在发送成功后即清空，
                      文件只在消息气泡里保留，避免"发完还挂在输入框上方" */}
                  {msg.attachments && msg.attachments.length > 0 && (
                    <div className={styles.msgAttachments}>
                      {msg.attachments.map(att => (
                        <div key={att.fileHash} className={styles.msgAttachment}>
                          <span className={styles.msgAttachmentIcon}>
                            <FileText size={14} />
                          </span>
                          <span className={styles.msgAttachmentBody}>
                            <span
                              className={styles.msgAttachmentName}
                              title={att.name}
                            >
                              {att.name}
                            </span>
                            <span className={styles.msgAttachmentMeta}>
                              {formatSize(att.size)}
                              {att.ext ? ` · ${att.ext.toUpperCase()}` : ''}
                            </span>
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                  <span style={{ whiteSpace: 'pre-wrap' }}>{msg.content}</span>
                </>
              ) : msg.isTestResult && msg.instructionSets ? (
                <TestCaseView
                  instructionSets={msg.instructionSets}
                  requestId={msg.requestId}
                />
              ) : (
                <Markdown
                  remarkPlugins={[remarkGfm]}
                  components={markdownComponents}
                >
                  {msg.content}
                </Markdown>
              )}
            </div>
          </div>
        </div>

        {(isLastInGroup || !isFirstInGroup) && (
          <div
            className={styles.messageMeta}
            style={{
              marginLeft: msg.role === 'agent' ? 44 : 0,
              justifyContent:
                msg.role === 'user' ? 'flex-end' : 'flex-start',
            }}
          >
            {/* 选中态：用户提问勾选锁定不可取消；AI 回复勾选可取消（取消即取消整组） */}
            {isSelected && (
              <Checkbox
                checked
                disabled={msg.role === 'user'}
                onCheckedChange={
                  msg.role === 'agent'
                    ? () => onToggleGroup(msg.requestId!)
                    : undefined
                }
                className={
                  msg.role === 'user'
                    ? styles.userLockCheckbox
                    : styles.agentCheckbox
                }
                aria-label={
                  msg.role === 'user'
                    ? '已选择，不可单独取消'
                    : '取消选择该组对话'
                }
              />
            )}
            <span className={styles.messageTime}>
              {formatTime(msg.timestamp)}
            </span>
            <div className={styles.messageActions}>
              <button
                className={styles.messageActionBtn}
                onClick={() => onCopy(msg.content, msg.id)}
                title="复制"
              >
                {copiedId === msg.id ? (
                  <CheckCheck size={13} />
                ) : (
                  <Copy size={13} />
                )}
              </button>
              {/* 用量入口：紧邻删除图标之前；只有 AI 回复携带 request_id 时才有 */}
              {msg.role === 'agent' && msg.requestId && (
                <UsagePopover requestId={msg.requestId} />
              )}
              {/* 只有 AI 回复下放删除按钮，作为整组问答的选中入口；用户提问不提供删除入口 */}
              {msg.role === 'agent' && msg.requestId && (
                <button
                  className={styles.messageActionBtn}
                  onClick={() => onToggleGroup(msg.requestId!)}
                  title={isSelected ? '取消选择' : '删除'}
                  style={
                    isSelected
                      ? {
                          color: '#ef4444',
                          opacity: 1,
                          background: 'var(--color-error-bg)',
                        }
                      : { color: '#94a3b8' }
                  }
                >
                  <Trash2 size={13} />
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    )
    elements.push(bubble)
  })

  return <>{elements}</>
})

/* ===== 组件 ===== */

export default function Chat() {
  const { connectionInfo, send, onMessage } = useWebSocket()
  const newChatFlag = useChatStore(s => s.newChatFlag)
  const sessionId = useChatStore(s => s.sessionId)
  const setSessionId = useChatStore(s => s.setSessionId)
  const selectedSessionId = useChatStore(s => s.selectedSessionId)
  const historyMessages = useChatStore(s => s.historyMessages)
  const loadingHistory = useChatStore(s => s.loadingHistory)
  const upsertLocalSession = useChatStore(s => s.upsertLocalSession)
  const refreshSessionIds = useChatStore(s => s.refreshSessionIds)
  const revalidateSession = useChatStore(s => s.revalidateSession)
  const thinkingContent = useChatStore(s => s.thinkingContent)
  const isThinking = useChatStore(s => s.isThinking)
  const contextUsage = useChatStore(s => s.contextUsage)
  const setThinkingChunk = useChatStore(s => s.setThinkingChunk)
  const clearThinking = useChatStore(s => s.clearThinking)
  const requestNewChat = useChatStore(s => s.requestNewChat)
  const setContextUsage = useChatStore(s => s.setContextUsage)
  const clearContextUsage = useChatStore(s => s.clearContextUsage)
  const modes = useChatStore(s => s.modes)
  const modesLoaded = useChatStore(s => s.modesLoaded)
  const currentMode = useChatStore(s => s.currentMode)
  const loadModes = useChatStore(s => s.loadModes)
  const setCurrentMode = useChatStore(s => s.setCurrentMode)
  const [messages, setMessages] = useState<DisplayMessage[]>([])
  const [input, setInput] = useState('')
  const [isTyping, setIsTyping] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  // 文件上传：待发送文件 chips + 上传菜单开关
  const [fileChips, setFileChips] = useState<UploadChip[]>([])
  /** 上一次生效的 selectedSessionId（用于识别"真正的会话切换"，首次挂载不算切换） */
  const prevSelectedSessionRef = useRef<string | null | undefined>(undefined)

  /** 就地移除指定 chip（仅本地状态，不触发服务端清理；供上传被拒等"无服务端残留"路径使用） */
  const dropChip = useCallback((chipId: string) => {
    setFileChips(prev => prev.filter(c => c.id !== chipId))
  }, [])

  /**
   * 把「已发送消息」里的附件快照还原成待发送 chip。
   *
   * 取消生成 / 断线丢失请求后调用：这一轮服务端不会留存引用，但文档本身还在暂存/归档里，
   * 还原后可直接重问，不必重新上传。
   * 注意：还原的 chip 不带加密 fileId → 移除时不会调 /files/cancel，服务端暂存/产物按 1h TTL 回收。
   */
  const restoreChips = useCallback((attachments: ChatAttachment[]) => {
    if (attachments.length === 0) return
    setFileChips(prev => {
      const known = new Set(prev.map(c => c.fileHash))
      const add: UploadChip[] = attachments
        .filter(a => !known.has(a.fileHash))
        .map(a => ({
          id: `file_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          name: a.name,
          size: a.size,
          ext: a.ext,
          fileHash: a.fileHash,
          status: 'done',
        }))
      return add.length > 0 ? [...prev, ...add] : prev
    })
  }, [])
  const [uploadMenuOpen, setUploadMenuOpen] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [showPingInfo, setShowPingInfo] = useState(false)
  const [showThinking, setShowThinking] = useState(false)
  // 批量删除：选中的对话组（key = request_id）
  const [selectedGroupIds, setSelectedGroupIds] = useState<Set<string>>(new Set())
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const { isMobile: isMobileView, setIsOpen: setSidebarOpen, collapsed, setCollapsed } = useSidebarContext()
  const [contextBanner, setContextBanner] = useState<{ type: 'high_water' | 'suggest_new'; usage: ContextUsage } | null>(null)
  const currentRequestIdRef = useRef<string | null>(null)
  /** 是否有一条已交给服务端、尚未收到 chat.receive 的请求（断线复位判定用） */
  const serverRequestPendingRef = useRef(false)
  /** 断线时正等着回复 → 重连（或超时）后需要复位 */
  const droppedWhilePendingRef = useRef(false)
  /** 断线复位超时定时器（后端长时间不回时也不让界面永久卡住） */
  const dropResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** 镜像当前消息列表，供 WS 回调内判断「取消生成后会话是否已空」 */
  const messagesStateRef = useRef<DisplayMessage[]>([])
  const messagesRef = useRef<HTMLDivElement>(null)
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const [wsReady, setWsReady] = useState(false)
  const [activeQIdx, setActiveQIdx] = useState(-1)
  const [hoveredQIdx, setHoveredQIdx] = useState<number | null>(null)
  const [collapsedSearch, setCollapsedSearch] = useState(false)
  const collapsedSearchRef = useRef<HTMLInputElement>(null)

  /**
   * 断线复位：给「已经发出、但永远收不到回复」的那一轮收尾。
   *
   * 为什么必须兜底：WS 断开时请求可能正被服务端处理。服务端检测到
   * `client_state != CONNECTED` 会按取消处理（不保存 assistant 回复、软删该条 user 提问），
   * 并且**不会再发 chat.receive**；而 isTyping 只在 chat.receive 里复位，
   * 不兜底就会永久卡在「AI 正在回复...」，输入框一直禁用。
   *
   * 收尾动作：移除本地这条悬空提问 → 文本回填输入框、附件还回待发送区 → 插一条系统消息说明。
   */
  const resetDroppedRequest = useCallback((notice: string) => {
    if (!serverRequestPendingRef.current) return
    // 已经不在等待（期间切了会话 / 收到过回复）→ 只清标记，绝不把旧会话的问题和附件带到当前会话
    if (!isTyping) {
      serverRequestPendingRef.current = false
      droppedWhilePendingRef.current = false
      return
    }
    serverRequestPendingRef.current = false
    droppedWhilePendingRef.current = false
    const rid = currentRequestIdRef.current
    currentRequestIdRef.current = null
    setIsTyping(false)
    useChatStore.setState({ isThinking: false })
    clearThinking()
    setShowThinking(false)
    // 服务端已软删这条提问：本地也移除，并把问题文本/附件还回输入区，方便一键重发
    const pending = rid
      ? messagesStateRef.current.filter(m => m.requestId === rid)
      : []
    const question = pending.find(m => m.role === 'user')?.content
    if (question) setInput(question)
    restoreChips(pending.flatMap(m => m.attachments ?? []))
    setMessages(prev => [
      ...(rid ? prev.filter(m => m.requestId !== rid) : prev),
      {
        id: generateId(),
        role: 'system',
        content: notice,
        timestamp: new Date(),
      },
    ])
  }, [clearThinking, isTyping, restoreChips])

  // 提取所有用户提问用于导航标记
  const questions = useMemo(() => {
    return messages.filter(m => m.role === 'user').map(m => ({ msgId: m.id, text: m.content }))
  }, [messages])

  // 按位置把「用户提问 + 紧随其后的 AI 回复」配成一组问答
  // 组 key = AI 回复的 request_id（后端按 request_id 成组删除）
  // 用户提问按位置归属 → 勾选 AI 回复时其前面的用户提问必然联动置灰，不依赖两侧 request_id 一致
  interface QaGroup {
    key: string
    userId: string | null
    userContent: string | null
    agentId: string
  }
  const qaGroups = useMemo<QaGroup[]>(() => {
    const groups: QaGroup[] = []
    let pendingUser: { id: string; content: string } | null = null
    for (const m of messages) {
      if (m.role === 'user') {
        pendingUser = { id: m.id, content: m.content }
      } else if (m.role === 'agent' && m.requestId) {
        groups.push({
          key: m.requestId,
          userId: pendingUser?.id ?? null,
          userContent: pendingUser?.content ?? null,
          agentId: m.id,
        })
        pendingUser = null
      }
    }
    return groups
  }, [messages])

  // 派生选中组 key：自动过滤已不存在的组（切换会话/删除消息后自动清理）
  const effectiveSelectedGroups = useMemo(() => {
    if (selectedGroupIds.size === 0) return selectedGroupIds
    const keys = new Set(qaGroups.map(g => g.key))
    const next = new Set<string>()
    selectedGroupIds.forEach(id => { if (keys.has(id)) next.add(id) })
    return next.size === selectedGroupIds.size ? selectedGroupIds : next
  }, [selectedGroupIds, qaGroups])

  // 选中组对应的消息 id（用户提问 + AI 回复），MessageList 据此判断置灰/勾选
  const selectedMessageIds = useMemo(() => {
    const ids = new Set<string>()
    for (const g of qaGroups) {
      if (!effectiveSelectedGroups.has(g.key)) continue
      if (g.userId) ids.add(g.userId)
      ids.add(g.agentId)
    }
    return ids
  }, [qaGroups, effectiveSelectedGroups])

  // 选中的提问内容（用于删除确认弹窗预览）
  const selectedUserQuestions = useMemo(() => {
    const list: string[] = []
    for (const g of qaGroups) {
      if (effectiveSelectedGroups.has(g.key) && g.userContent) list.push(g.userContent)
    }
    return list
  }, [qaGroups, effectiveSelectedGroups])

  // 删除确认弹窗预览：长文本 JS 截断展示"…"；对话组过多时只展示前几条 + 总数
  const deletePreview = useMemo(() => {
    const MAX_ITEMS = 4
    const MAX_CHARS = 20
    const items = selectedUserQuestions.slice(0, MAX_ITEMS).map(t =>
      t.length > MAX_CHARS ? `${t.slice(0, MAX_CHARS)}…` : t,
    )
    return { items, more: selectedUserQuestions.length - items.length }
  }, [selectedUserQuestions])

  // 切换某一组问答的选中状态（点删除按钮 / 取消勾选 AI 回复都会走到这里）
  const toggleGroup = useCallback((requestId: string) => {
    setSelectedGroupIds(prev => {
      const next = new Set(prev)
      if (next.has(requestId)) next.delete(requestId)
      else next.add(requestId)
      return next
    })
  }, [])

  const clearSelection = useCallback(() => setSelectedGroupIds(new Set()), [])

  // 滚动时更新活跃提问索引（以可视区顶部为基准）
  const handleMsgScroll = useCallback(() => {
    const el = messagesRef.current
    if (!el || !questions.length) { setActiveQIdx(-1); return }
    const markers = el.querySelectorAll('[data-qmark]')
    const scrollTop = el.scrollTop
    let closest = 0, minDist = Infinity
    questions.forEach((_, i) => {
      const child = markers[i] as HTMLElement | undefined
      if (child) {
        const dist = Math.abs(child.offsetTop - scrollTop)
        if (dist < minDist) { minDist = dist; closest = i }
      }
    })
    setActiveQIdx(closest)
  }, [questions])

  useEffect(() => {
    const el = messagesRef.current
    if (!el) return
    el.addEventListener('scroll', handleMsgScroll, { passive: true })
    handleMsgScroll()
    return () => el.removeEventListener('scroll', handleMsgScroll)
  }, [handleMsgScroll])

  // 非流式模式（如 test 模式，后端 suppress_stream=True，无 chat.thinking 推送）
  const instructionSetsBySession = useChatStore(s => s.instructionSetsBySession)
  const setInstructionSets = useChatStore(s => s.setInstructionSets)
  const isNonStreamingMode = currentMode === 'test'
  const loadingLabel = isNonStreamingMode ? '正在生成测试用例...' : '正在思考...'

  const { status, pingHealthy, lastPingAt, lastPongAt, pingCount, pongCount, latency } =
    connectionInfo
  const isConnected = status === 'connected' && pingHealthy
  const isDegraded = status === 'connected' && !pingHealthy
  // 历史会话切换中且尚无内容 → 显示会话加载态，而不是空会话欢迎页
  const isSessionLoading = loadingHistory && messages.length === 0
  const isWelcome = messages.length === 0 && !isTyping && !isSessionLoading

  // 连接状态变化时更新
  useEffect(() => {
    setWsReady(isConnected)
  }, [isConnected])

  // 断线 → 在途请求不会再有回复：重连成功或 10s 超时后复位，避免永久卡在「AI 正在回复...」
  useEffect(() => {
    const notice = '网络连接已中断，本次回答未收到，请重新发送'
    if (status === 'connected') {
      if (dropResetTimerRef.current) {
        clearTimeout(dropResetTimerRef.current)
        dropResetTimerRef.current = null
      }
      // 重连成功：旧连接上的请求已经不存在，立即收尾
      if (droppedWhilePendingRef.current) resetDroppedRequest(notice)
      return
    }
    // 未连接：只有"确实有一条请求在途"才需要兜底（本地 mock 回复不算）
    if (!isTyping || !serverRequestPendingRef.current) return
    droppedWhilePendingRef.current = true
    if (!dropResetTimerRef.current) {
      dropResetTimerRef.current = setTimeout(() => {
        dropResetTimerRef.current = null
        resetDroppedRequest(notice)
      }, 10_000)
    }
  }, [status, isTyping, resetDroppedRequest])

  // 卸载时清掉断线复位定时器
  useEffect(
    () => () => {
      if (dropResetTimerRef.current) clearTimeout(dropResetTimerRef.current)
      dropResetTimerRef.current = null
    },
    [],
  )

  // 页面加载时获取模式列表（已加载则复用 store 缓存，不再重复请求）
  useEffect(() => {
    if (!modesLoaded) loadModes()
  }, [loadModes, modesLoaded])

  // 注册 WS 消息回调
  useEffect(() => {
    const unsub = onMessage((msg: WsMessage) => {
      // 流式思考过程 — 逐 chunk 追加 (通过主 WS 通道推送)
      if (msg.event === 'chat.thinking' && msg.code === 3001) {
        const data = msg.data as { content?: string } | null
        if (data?.content) setThinkingChunk(data.content)
        return
      }

      // 聊天回复 — 成功
      if (msg.event === 'chat.receive' && msg.code === 3001) {
        setIsTyping(false)
        currentRequestIdRef.current = null
        serverRequestPendingRef.current = false
        droppedWhilePendingRef.current = false
        useChatStore.setState({ isThinking: false })
        const data = msg.data as {
          reply?: string
          session_id?: string
          context_usage?: ContextUsage
          instruction_sets?: InstructionSetItem[]
          cancelled?: boolean
          /** D22：本轮未被处理的文件与原因（部分失败时后端不短路，随成功响应回报） */
          failed_files?: { file_id?: string; reason?: string }[]
        } | null

        // 用户取消生成：后端已删除该组问答（未落库部分回复、软删用户提问）
        // 前端丢弃部分回复并移除对应提问，保持与服务端一致
        if (data?.cancelled) {
          clearThinking()
          clearContextUsage()
          setContextBanner(null)
          setShowThinking(false)
          const next = messagesStateRef.current.filter(
            m => m.requestId !== msg.request_id,
          )
          setMessages(next)
          // 取消 = 该组问答被后端软删，文件正文也不会留在历史里。
          // 把这一轮已发出的附件放回待发送区，用户可直接重问，不必重新上传。
          restoreChips(
            messagesStateRef.current
              .filter(m => m.requestId === msg.request_id)
              .flatMap(m => m.attachments ?? []),
          )
          // 第一次问答即取消 → 会话已空，复位到欢迎页。
          // 清空 session_id，避免下一次发送带着失效 session_id 把已删除的会话复活
          if (next.length === 0) {
            setSessionId('')
            useChatStore.setState({ selectedSessionId: null, historyMessages: [] })
          }
          // 刷新侧边栏（仅 1 个 /chat/sessions 请求），让已删除的会话从历史列表消失
          void refreshSessionIds()
          return
        }

        const reply = data?.reply || msg.msg || '收到空回复'
        const instructionSets = data?.instruction_sets
        // 保存服务端返回的 session_id（新建会话时后端自动生成）
        const newSessionId = data?.session_id
        if (newSessionId) {
          setSessionId(newSessionId)
          // 该会话尚未出现在侧边栏（新建的会话）→ 本地乐观插入 + 一次列表对齐，
          // 替代原先 setSessionId 触发的 1+2N 全量重载
          const known = useChatStore.getState().sessions.some(x => x.id === newSessionId)
          if (!known) {
            const firstUser = messagesStateRef.current.find(m => m.role === 'user')
            upsertLocalSession(newSessionId, firstUser ? truncateTitle(firstUser.content) : '')
            void refreshSessionIds(newSessionId)
          }
        }
        // 保存最终的 context_usage（覆盖 chat.context_info 可能先收到的值）
        if (data?.context_usage) setContextUsage(data.context_usage)
        // 保存指令集到 store，供历史消息渲染使用
        if (instructionSets && instructionSets.length > 0 && newSessionId) {
          setInstructionSets(newSessionId, instructionSets)
        }
        // 本轮有文件没处理成功（如 TTL 过期 / 解析失败）→ 逐条提示。
        // 后端只回 file_id + reason，文件名就从刚发出的那条消息快照里反查。
        const failedFiles = Array.isArray(data?.failed_files) ? data.failed_files : []
        if (failedFiles.length > 0) {
          const sentAttachments =
            [...messagesStateRef.current]
              .reverse()
              .find(m => m.role === 'user' && m.attachments?.length)?.attachments ?? []
          failedFiles.forEach(f => {
            const fileHash = String(f.file_id ?? '')
            const name =
              sentAttachments.find(a => a.fileHash === fileHash)?.name
              ?? `文件 ${fileHash.slice(0, 8)}…`
            toast.error(`文件「${name}」未能处理：${f.reason || '未知原因'}`, { duration: 6000 })
          })
        }
        setMessages(prev => [
          ...prev,
          {
            id: generateId(),
            role: 'agent',
            content: reply,
            timestamp: new Date(msg.timestamp),
            requestId: msg.request_id,
            isTestResult: !!(instructionSets && instructionSets.length > 0),
            instructionSets,
          },
        ])
        return
      }

      // 会话创建成功 — 保存 session_id
      if (msg.event === 'chat.started' && msg.code === 3001) {
        const sessionId = (msg.data as { session_id?: string })?.session_id
        if (sessionId) setSessionId(sessionId)
        return
      }

      // 聊天回复 — 失败
      if (msg.event === 'chat.receive' && msg.code !== 3001) {
        setIsTyping(false)
        serverRequestPendingRef.current = false
        droppedWhilePendingRef.current = false
        useChatStore.setState({ isThinking: false })
        setMessages(prev => [
          ...prev,
          {
            id: generateId(),
            role: 'system',
            content: msg.msg || 'AI 回复异常',
            timestamp: new Date(msg.timestamp),
          },
        ])
        return
      }

      // 上下文水位信息 — 在流式输出前推送
      if (msg.event === 'chat.context_info' && msg.code === 3001) {
        const usage = msg.data as ContextUsage | null
        if (usage) {
          setContextUsage(usage)
          // 高水位告警
          if (usage.ratio > 0.9) {
            setContextBanner({ type: 'high_water', usage })
          }
          if (usage.suggest_new) {
            setContextBanner({ type: 'suggest_new', usage })
          }
          // 已截断 → 显示系统消息
          if (usage.truncated && usage.dropped > 0) {
            setMessages(prev => [
              ...prev,
              {
                id: generateId(),
                role: 'system',
                content: `已自动截断 ${usage.dropped} 条较早对话内容（上下文共 ${Math.round(usage.ratio * 100)}% 已使用）`,
                timestamp: new Date(msg.timestamp),
              },
            ])
          }
        }
        return
      }

      // 连接错误事件
      if (msg.event === 'conn.error') {
        setMessages(prev => [
          ...prev,
          {
            id: generateId(),
            role: 'system',
            content: msg.msg || '连接异常，请稍后重试',
            timestamp: new Date(msg.timestamp),
          },
        ])
        return
      }

      // 兜底 — 任意非成功事件显示为系统消息（便于调试）
      if (msg.code !== 3001) {
        console.warn('[Chat] 未处理的事件: event=%s code=%d msg=%s', msg.event, msg.code, msg.msg)
        // 重置流式等待状态，避免页面因等待响应而卡死（如后端校验失败时仍保持 isTyping=true）
        setIsTyping(false)
        currentRequestIdRef.current = null
        useChatStore.setState({ isThinking: false })
        setMessages(prev => [
          ...prev,
          {
            id: generateId(),
            role: 'system',
            content: `[${msg.event}] ${msg.msg || '请求异常'}`,
            timestamp: new Date(msg.timestamp),
          },
        ])
        return
      }
    })
    return unsub
    // 依赖项均为 zustand store 的稳定 action 引用（身份恒定），不会导致重复订阅
  }, [
    onMessage,
    setThinkingChunk,
    clearThinking,
    setContextUsage,
    clearContextUsage,
    setInstructionSets,
    setSessionId,
    refreshSessionIds,
    upsertLocalSession,
    restoreChips,
  ])

  // 自动滚动到底部
  const scrollToBottom = useCallback(() => {
    requestAnimationFrame(() => {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
    })
  }, [])

  useEffect(() => {
    scrollToBottom()
  }, [messages, isTyping, scrollToBottom])

  // 镜像当前消息列表到 ref（WS 回调内需读取最新的 messages，闭包内的 messages 是初始值）
  useEffect(() => {
    messagesStateRef.current = messages
  }, [messages])

  // 自动调整输入框高度
  useEffect(() => {
    const el = inputRef.current
    if (el) {
      el.style.height = 'auto'
      el.style.height = Math.min(el.scrollHeight, 120) + 'px'
    }
  }, [input])

  // 新建对话：清空消息 → 发送 chat.start 创建新会话
  useEffect(() => {
    if (newChatFlag > 0) {
      setMessages([])
      clearThinking()
      setShowThinking(false)
      setSessionId('')
      // 待发送文件属于上一个会话的上下文：新建对话必须一并丢弃，
      // 否则 file_id 会被带进新 session（服务端按 {session_id}/{file_id} 重新解析）
      setFileChips([])
      send('chat.start', {})
    }
  }, [newChatFlag, send, setSessionId, clearThinking])

  // 选中历史会话 → 渲染消息记录
  // 注意：不再要求 historyMessages.length > 0 —— 空会话也要走完这段，
  // 否则点击一个没有消息的历史会话会残留下上一个会话的内容。
  // 缓存命中的消息由 selectSession 同步写入 historyMessages，因此这里几乎立即渲染。
  useEffect(() => {
    if (!selectedSessionId) return
    setMessages(mapHistoryToDisplay(historyMessages, selectedSessionId, instructionSetsBySession))
    clearThinking()
    setShowThinking(false)
    setSessionId(selectedSessionId)
    setIsTyping(false)
  }, [selectedSessionId, historyMessages, setSessionId, clearThinking, instructionSetsBySession])

  // 切换会话 → 丢弃上一个会话的待发送附件
  //
  // file_id 是**会话级**的：服务端解析缓存/归档目录都挂在 {session_id}/{file_id} 下。
  // 把上一个会话的 chip 带进新会话，会以新 session 重新解析（缓存不命中），
  // 而上传暂存只有 1h TTL，过期后只会拿到 failed_files("文件不存在或已失效")。
  // 放在独立 effect 里（只依赖 selectedSessionId），避免指令集/历史刷新时误清草稿。
  useEffect(() => {
    // 首次挂载不算切换（此时本就没有 chip，也不该清空用户刚选好的文件）
    if (prevSelectedSessionRef.current === undefined) {
      prevSelectedSessionRef.current = selectedSessionId
      return
    }
    if (prevSelectedSessionRef.current === selectedSessionId) return
    prevSelectedSessionRef.current = selectedSessionId
    setFileChips([])
  }, [selectedSessionId])

  const { label, color, icon: StatusIcon } = statusConfig[status]
  const statusLabel = isDegraded ? '连接异常' : label
  const statusColor = isDegraded ? '#f97316' : color
  const StatusIconComp = isDegraded ? WifiOff : StatusIcon

  // 停止 AI 生成
  const handleStop = useCallback(async () => {
    const rid = currentRequestIdRef.current
    if (!rid) return
    try {
      await stopStreamAPI(rid)
    } catch (e) {
      console.warn('[Chat] 停止生成请求失败', e)
      const msg = e instanceof Error ? e.message : '停止生成失败'
      if (msg) toast.error(msg)
    }
  }, [])

  // 点击回形针菜单项 → 按选项设置 accept 后唤起文件选择
  const handleUploadOption = useCallback((opt: UploadOption) => {
    if (fileInputRef.current) fileInputRef.current.accept = opt.accept
    fileInputRef.current?.click()
  }, [])

  // 打开/关闭上传菜单：已有文件时点击回形针 → 直接弹明显提示，不打开菜单
  const handleUploadMenuChange = useCallback((open: boolean) => {
    if (open && fileChips.length > 0) {
      toast.warning(`已上传文档「${fileChips[0].name}」，当前会话仅支持一个文件，请先移除后再上传`, { duration: 4000 })
      return // 不打开菜单
    }
    setUploadMenuOpen(open)
  }, [fileChips])

  // 点击菜单项：已有文件时直接提示，不打开文件选择框
  const handleUploadOptionSelect = useCallback((opt: UploadOption) => {
    if (fileChips.length > 0) {
      toast.warning(`已上传文档「${fileChips[0].name}」，请先移除后再上传新文件`, { duration: 4000 })
      return
    }
    handleUploadOption(opt)
  }, [fileChips, handleUploadOption])

  // 选择文件后：单文件限制 → 预校验 → 调用 POST /files/upload → 更新 chip 状态
  const handleFileChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = '' // 允许重复选择同一文件
    if (!file) return

    // 后端一次会话仅接收一个文件：必须先移除当前文件才能再次上传
    if (fileChips.length > 0) {
      toast.warning(`已上传文档「${fileChips[0].name}」，当前会话仅支持一个文件，请先移除后再上传`, { duration: 4000 })
      return
    }

    // 前端预校验（与后端白名单对齐），避免无效请求
    const ext = file.name.includes('.') ? file.name.split('.').pop()!.toLowerCase() : ''
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      toast.error('仅支持 docx / md 文件')
      return
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      toast.error(`文件大小超过 ${MAX_UPLOAD_BYTES / (1024 * 1024)}MB 限制`)
      return
    }

    const chip: UploadChip = {
      id: `file_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      name: file.name,
      size: file.size,
      ext,
      status: 'uploading',
    }
    setFileChips(prev => [...prev, chip])

    // 调用后端上传接口（业务失败后端也返回 HTTP 200，走 res.code !== 1001 分支）
    try {
      const res = await uploadFile(file)
      const uploaded = res.code === 1001 ? res.data?.files?.[0] : undefined
      if (uploaded) {
        // 上传响应下发的是**加密** file_id：解密还原明文（64 位 hex）供 chat.send 使用；
        // 密文仍保留在 fileId 上，专供 /files/cancel 删除服务端暂存
        const fileHash = await decryptFileId(uploaded.file_id)
        if (!fileHash) {
          // 解密失败/形态非法 → 文件无法随消息发出：移除 chip + 回收服务端暂存
          dropChip(chip.id)
          toast.error('文件标识校验失败，请重新上传', { duration: 6000 })
          cancelUploads([uploaded.file_id]).catch(() => {})
          return
        }
        // 用后端返回的清洗后文件名 / 大小 / 明文 file_id 更新 chip
        setFileChips(prev =>
          prev.map(c =>
            c.id === chip.id
              ? {
                  ...c,
                  status: 'done',
                  name: uploaded.file_name,
                  size: uploaded.size,
                  ext: uploaded.extension || ext,
                  fileId: uploaded.file_id,
                  fileHash,
                  expiredAt: uploaded.expired_at ?? undefined,
                }
              : c,
          ),
        )
      } else {
        // 上传被拒（HTTP 200 + code !== 1001）：EMF/WMF 等文档不受支持时后端在**上传期门禁**直接拒绝，
        // 不落任何文件、不颁发 file_id，故这里只需移除 chip + 弹出后端文案，无需调 /files/cancel。
        dropChip(chip.id)
        toast.error(res.msg || '文件上传失败', { duration: 6000 })
      }
    } catch (err) {
      setFileChips(prev =>
        prev.map(c =>
          c.id === chip.id
            ? { ...c, status: 'error', errorMsg: err instanceof Error ? err.message : '上传失败，请稍后重试' }
            : c,
        ),
      )
    }
  }, [fileChips, dropChip])

  // 移除文件 chip：乐观移除本地；已上传成功的文件同时调用后端取消接口删除服务端暂存
  const removeFileChip = useCallback((chip: UploadChip) => {
    setFileChips(prev => prev.filter(c => c.id !== chip.id))

    // 已上传成功（持有加密 file_id）→ 调用 POST /files/cancel 删除服务端暂存文件与 meta
    if (chip.status === 'done' && chip.fileId) {
      cancelUploads([chip.fileId])
        .then(res => {
          if (res.code !== 1001) {
            toast.warning(res.msg || '服务端文件清理失败，将在 1 小时后自动过期', { duration: 4000 })
          }
        })
        .catch(() => {
          toast.warning('服务端文件清理失败，将在 1 小时后自动过期', { duration: 4000 })
        })
    }
  }, [])

  // 发送消息
  const handleSend = useCallback(() => {
    const text = input.trim()
    if (!text || isTyping) return

    // 上传未完成就发送 → file_ids 只取 done 的 chip，文件会被**静默丢弃**（chip 还留着）。
    // 这里直接拦住，等上传完成（chip 变「已就绪」）再发。
    if (fileChips.some(c => c.status === 'uploading')) {
      toast.warning('文件还在上传，请稍候再发送', { duration: 3000 })
      return
    }
    // 上传失败的 chip 同理：不允许静默跳过，先移除（或重新上传）再发。
    if (fileChips.some(c => c.status === 'error')) {
      toast.warning('有文件上传失败，请先移除该文件再发送', { duration: 4000 })
      return
    }

    // 本轮随消息发出的文件：在**发送这一刻**从待发送 chip 拷一份快照，
    // 让「输入框草稿」与「已发送附件」彻底解耦（草稿随后清空，附件挂在消息上）。
    const sendingChips = fileChips.filter(c => c.status === 'done' && c.fileHash)
    const attachments: ChatAttachment[] = sendingChips.map(c => ({
      fileHash: c.fileHash as string,
      name: c.name,
      size: c.size,
      ext: c.ext,
    }))
    const sendingChipIds = new Set(sendingChips.map(c => c.id))

    // 清空上一轮的思考过程和上下文水位
    clearThinking()
    clearContextUsage()
    setContextBanner(null)
    useChatStore.setState({ isThinking: true })
    setShowThinking(true)

    // 显示用户消息
    const userMsg: DisplayMessage = {
      id: generateId(),
      role: 'user',
      content: text,
      timestamp: new Date(),
      ...(attachments.length > 0 ? { attachments } : {}),
    }
    setMessages(prev => [...prev, userMsg])
    setInput('')
    setIsTyping(true)

    if (wsReady) {
      // 通过 WebSocket 发送 — 携带 session_id / mode / file_ids 匹配后端 StandardChatEventTemplate
      // session_id 必须是**明文**（后端 WS 业务层直接拿它查库），store 内已统一存明文
      const payload: Record<string, unknown> = { message: text }
      if (sessionId) payload.session_id = sessionId
      const _mode = useChatStore.getState().currentMode
      if (_mode && _mode !== 'default') payload.mode = _mode
      // 已上传成功的文件携带**明文** file_id（64 位 hex）触发后端文件解析链路；
      // 缺省/空数组 = 纯文本提问，后端 step_consume_files 零成本直通
      const fileIds = attachments.map(a => a.fileHash)
      if (fileIds.length > 0) payload.file_ids = fileIds
      // 新会话首条消息：先把侧边栏行本地插入（标题取本条提问），
      // 避免等待 /chat/sessions 重拉才出现，也不再触发 1+2N 全量刷新
      if (sessionId && !useChatStore.getState().sessions.some(x => x.id === sessionId)) {
        upsertLocalSession(sessionId, truncateTitle(text))
      }
      // 发送并捕获返回的 request_id，关联到刚添加的用户消息
      // 标记"已交给服务端、还没收到 chat.receive"：断线兜底（resetDroppedRequest）据此判断是否存在悬空请求
      serverRequestPendingRef.current = true
      send('chat.send', payload).then(sentMsg => {
        const rid = sentMsg?.request_id
        if (!rid) {
          // 没有 request_id = 消息并未真正发出（WS 刚好断开 / 加密失败）：
          // 回滚本条提问，待发送文件原样保留，让用户重试，避免「看着发出去了其实没有」
          serverRequestPendingRef.current = false
          setMessages(prev => prev.filter(m => m.id !== userMsg.id))
          setIsTyping(false)
          useChatStore.setState({ isThinking: false })
          toast.error('消息发送失败，请重试')
          return
        }
        currentRequestIdRef.current = rid
        setMessages(prev => {
          const msgs = [...prev]
          const last = msgs[msgs.length - 1]
          if (last?.role === 'user' && !last.requestId) {
            msgs[msgs.length - 1] = { ...last, requestId: rid }
          }
          return msgs
        })
        // 真正发出去了：清空本轮已发送的 chip。
        // 后续追问仍能引用该文档——服务端已把文件正文拼进本条 user 消息并落库，
        // build_context 从历史里就能读到，无需每轮重复携带 file_ids。
        if (sendingChipIds.size > 0) {
          setFileChips(prev => prev.filter(c => !sendingChipIds.has(c.id)))
        }
      })
    } else {
      // WS 未连接，使用兜底回复（本地 mock 也视为本轮已发出 → 同样清空待发送区）
      if (sendingChipIds.size > 0) {
        setFileChips(prev => prev.filter(c => !sendingChipIds.has(c.id)))
      }
      setTimeout(() => {
        const response =
          fallbackResponses[
            Math.floor(Math.random() * fallbackResponses.length)
          ]
        setMessages(prev => [
          ...prev,
          {
            id: generateId(),
            role: 'agent',
            content: response,
            timestamp: new Date(),
          },
        ])
        setIsTyping(false)
      }, 1200 + Math.random() * 1800)
    }
    // fileChips 必须入依赖：file_ids 从 chip 读取，否则闭包内会拿到上传前的旧值（空数组）
  }, [input, isTyping, wsReady, send, sessionId, clearThinking, clearContextUsage, fileChips, upsertLocalSession])

  // 键盘事件
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        handleSend()
      }
    },
    [handleSend],
  )

  // 删除成功后强制重校验当前会话（走 store 缓存，同时更新 sessionCache 与镜像，
  // 避免短时间内切走再切回时读到已删除的旧消息）
  const reloadMessages = useCallback(async () => {
    const targetSession = selectedSessionId || sessionId
    if (!targetSession) return
    try {
      await revalidateSession(targetSession)
    } catch {
      // 拉取失败：保持当前本地状态
    }
  }, [selectedSessionId, sessionId, revalidateSession])

  // 二次确认后批量删除选中的问答组（对接后端 message_delete 批量接口，全或无语义）
  const handleBatchDelete = useCallback(async () => {
    const ids = Array.from(effectiveSelectedGroups)
    if (ids.length === 0) return
    setDeleting(true)
    // 记录被移除的消息（含原位置），后端失败时回滚
    let removed: { msg: DisplayMessage; index: number }[] = []
    setMessages(prev => {
      removed = prev
        .map((m, i) => ({ msg: m, index: i }))
        .filter(({ msg }) => selectedMessageIds.has(msg.id))
      return prev.filter(m => !selectedMessageIds.has(m.id))
    })
    ids.forEach(id => useChatStore.getState().deleteMessage(id))
    setDeleteConfirmOpen(false)
    setSelectedGroupIds(new Set())

    const rollback = () => {
      setMessages(prev => {
        const next = [...prev]
        removed.forEach(({ msg, index }) => {
          next.splice(Math.min(index, next.length), 0, msg)
        })
        return next
      })
    }

    try {
      const res = await deleteMessagesAPI(ids)
      if (res.code === 1001) {
        // 删除成功 → 重新拉取消息，与服务端保持一致
        await reloadMessages()
        toast.success(`已删除 ${ids.length} 组对话`)
      } else {
        rollback()
        toast.error(res.msg || '删除失败')
      }
    } catch (e) {
      rollback()
      toast.error(e instanceof Error ? e.message : '删除失败，请稍后重试')
    } finally {
      setDeleting(false)
    }
  }, [effectiveSelectedGroups, selectedMessageIds, reloadMessages])

  // 点击建议问题
  const handleSuggestionClick = useCallback((text: string) => {
    setInput(text)
    inputRef.current?.focus()
  }, [])

  // 复制消息
  const handleCopy = useCallback(async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      const ta = document.createElement('textarea')
      ta.value = text
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      document.body.removeChild(ta)
    }
    setCopiedId(id)
    setTimeout(() => setCopiedId(null), 2000)
  }, [])

  return (
    <div className={styles.container}>
      {/* ===== 头部 ===== */}
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          {/* 侧边栏折叠时：左上工具栏 */}
          {collapsed && !isMobileView && (
            <div className={styles.collapsedTools}>
              <svg viewBox="0 0 28 28" fill="none" className={styles.collapsedIcon}>
                <defs>
                  <linearGradient id="clg" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="#818cf8" />
                    <stop offset="100%" stopColor="#6366f1" />
                  </linearGradient>
                </defs>
                <circle cx="14" cy="6" r="2.8" fill="url(#clg)" />
                <circle cx="6.5" cy="21" r="2.8" fill="url(#clg)" />
                <circle cx="21.5" cy="21" r="2.8" fill="url(#clg)" />
                <line x1="14" y1="8.5" x2="6.5" y2="18.5" stroke="#818cf8" strokeWidth="1.8" strokeLinecap="round" />
                <line x1="14" y1="8.5" x2="21.5" y2="18.5" stroke="#818cf8" strokeWidth="1.8" strokeLinecap="round" />
                <line x1="9.3" y1="21" x2="18.7" y2="21" stroke="#818cf8" strokeWidth="1.8" strokeLinecap="round" opacity="0.5" />
              </svg>
              <button className={styles.collapsedToolBtn} onClick={() => setCollapsed(false)} title="展开侧边栏">
                <PanelLeft size={16} />
              </button>
              {collapsedSearch ? (
                <div className={styles.collapsedSearchWrap}>
                  <input
                    ref={collapsedSearchRef}
                    className={styles.collapsedSearchInput}
                    placeholder="搜索对话记录..."
                    autoFocus
                    onBlur={() => setCollapsedSearch(false)}
                    onKeyDown={e => {
                      if (e.key === 'Escape') setCollapsedSearch(false)
                    }}
                  />
                </div>
              ) : (
                <button className={styles.collapsedToolBtn} onClick={() => { setCollapsedSearch(true); setTimeout(() => collapsedSearchRef.current?.focus(), 50) }} title="搜索对话记录">
                  <Search size={14} />
                </button>
              )}
              <button className={styles.collapsedToolBtn} onClick={requestNewChat} title="新建对话">
                <Plus size={16} />
              </button>
            </div>
          )}
          {/* 移动端汉堡按钮 */}
          <button
            className={styles.hamburgerBtn}
            onClick={() => setSidebarOpen(true)}
            title="打开侧边栏"
          >
            <Menu size={18} />
          </button>
          <div className={styles.headerInfo}>
            <div className={styles.headerTitle}>
              AI 测试助手
              {status === 'reconnecting' && (
                <span style={{ marginLeft: 8, fontSize: 12, color: '#f97316' }}>
                  (断线重连...)
                </span>
              )}
            </div>
            <div className={styles.headerSubtitle} style={{ color }}>
              在线 · 随时为你服务
            </div>
          </div>
        </div>
        <div className={styles.headerRight}>
          {/* 连接状态 */}
          <button
            className={cn(styles.modelBadge, styles.statusBtn)}
            onClick={() => setShowPingInfo(!showPingInfo)}
            title="点击查看连接详情"
          >
            <StatusIconComp
              size={12}
              className={status === 'connecting' || status === 'reconnecting' ? styles.spin : undefined}
            />
            <span>{statusLabel}</span>
          </button>

          {/* 模式选择器 */}
          <ModeSelector
            modes={modes}
            currentMode={currentMode}
            onModeChange={setCurrentMode}
            loaded={modesLoaded}
            compact={isMobileView}
          />

          {/* 导出指令集 */}
          <button
            className={cn(styles.exportBtn, (!sessionId || !instructionSetsBySession[sessionId]?.length) && styles.exportBtnDisabled)}
            onClick={async () => {
              if (!sessionId) return
              try {
                await exportInstructionSets(sessionId)
                toast.success('导出成功，文件已开始下载')
              } catch (e) {
                toast.error(e instanceof ExportError ? e.message : '网络异常，导出失败')
              }
            }}
            title={!sessionId || !instructionSetsBySession[sessionId]?.length ? '当前会话没有指令集数据，无法导出' : '导出当前会话的指令集为 Excel'}
          >
            <Download size={13} />
            <span>导出</span>
          </button>

          {/* 模型标识 */}
          <div className={styles.modelBadge}>
            <Sparkles size={13} />
            <span>DeepSeek V4.1 Flash</span>
          </div>
        </div>
      </div>

      {/* ===== Ping/Pong 详情面板 ===== */}
      <div className={cn(styles.pingPanel, showPingInfo && styles.pingPanelVisible)}>
          <div className={styles.pingPanelItem}>
            <span className={styles.pingLabel}>连接状态</span>
            <span className={styles.pingValue} style={{ color: statusColor }}>
              {statusLabel}
            </span>
          </div>
          <div className={styles.pingPanelItem}>
            <span className={styles.pingLabel}>Ping 发送</span>
            <span className={styles.pingValue}>{pingCount} 次</span>
          </div>
          <div className={styles.pingPanelItem}>
            <span className={styles.pingLabel}>Pong 接收</span>
            <span className={styles.pingValue}>{pongCount} 次</span>
          </div>
          {latency !== null && (
            <div className={styles.pingPanelItem}>
              <span className={styles.pingLabel}>网络延迟</span>
              <span
                className={styles.pingValue}
                style={{
                  color: latency < 100 ? '#22c55e' : latency < 300 ? '#f59e0b' : '#ef4444',
                }}
              >
                {latency} ms
              </span>
            </div>
          )}
          {lastPingAt && (
            <div className={styles.pingPanelItem}>
              <span className={styles.pingLabel}>上次 Ping</span>
              <span className={styles.pingValue}>
                {new Date(lastPingAt).toLocaleTimeString()}
              </span>
            </div>
          )}
          {lastPongAt && (
            <div className={styles.pingPanelItem}>
              <span className={styles.pingLabel}>上次 Pong</span>
              <span className={styles.pingValue}>
                {new Date(lastPongAt).toLocaleTimeString()}
              </span>
            </div>
          )}
        </div>

      {/* ===== 内容区域 ===== */}
      {isSessionLoading ? (
        /* 首次进入某个历史会话（缓存未命中）→ 轻量加载态，而不是空会话欢迎页 */
        <div className={styles.sessionLoading}>
          <Loader2 size={18} className={styles.spin} />
          <span className={styles.sessionLoadingText}>正在加载会话记录...</span>
        </div>
      ) : isWelcome ? (
        <div className={styles.welcome}>
          <NeuralNetworkIcon variant="background" />
          <div className={styles.welcomeContent}>
            <div className={styles.welcomeIcon}>
              <NeuralNetworkIcon />
            </div>
            <h2 className={styles.welcomeTitle}>有什么我可以帮助你的？</h2>
            <p className={styles.welcomeDesc}>
              {isConnected
                ? '已连接到服务端，可以开始对话了！'
                : '我是 AI 测试助手，可以帮你解答技术问题、编写代码、优化架构等。'}
            </p>
            {!isConnected && (
              <p className={styles.welcomeDesc} style={{ fontSize: 12, color: '#f59e0b' }}>
                正在连接服务端... 未连接时将使用本地模式回复
              </p>
            )}
            <div className={styles.welcomeSuggestions}>
              {suggestions.map((text, i) => (
                <button
                  key={i}
                  className={styles.suggestionChip}
                  onClick={() => handleSuggestionClick(text)}
                >
                  {text}
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div className={styles.messagesWrap}>
          <div className={styles.messages} ref={messagesRef}>
            <MessageList
              messages={messages}
              copiedId={copiedId}
              selectedMessageIds={selectedMessageIds}
              onCopy={handleCopy}
              onToggleGroup={toggleGroup}
            />

            {/* 思考过程区域（独立渲染，仅流式 chunk 时更新，不影响已渲染消息） */}
            {(thinkingContent || isThinking) && (
              <div className={styles.thinkingSection}>
                <button
                  className={styles.thinkingToggle}
                  onClick={() => setShowThinking(v => !v)}
                >
                  <span className={styles.thinkingToggleIcon}>
                    {isThinking && !showThinking ? '💭' : '🧠'}
                  </span>
                  <span>
                    {isThinking
                      ? showThinking
                        ? '隐藏处理过程'
                        : loadingLabel
                      : showThinking
                        ? '隐藏处理过程'
                        : '查看处理过程'}
                  </span>
                  <span className={styles.thinkingToggleArrow}>
                    {showThinking ? '▲' : '▼'}
                  </span>
                </button>

                {showThinking && (
                  <div className={styles.thinkingPanel}>
                    <div className={styles.thinkingContent}>
                      {thinkingContent ? (
                        <Markdown
                          remarkPlugins={[remarkGfm]}
                          components={markdownComponents}
                        >
                          {thinkingContent}
                        </Markdown>
                      ) : isNonStreamingMode ? (
                        <p style={{ color: '#94a3b8', fontStyle: 'italic' }}>
                          正在收集结果，请稍候...
                        </p>
                      ) : null}
                    </div>
                    {isThinking && (
                      <div className={styles.thinkingStreaming}>
                        <span className={styles.thinkingDot} />
                        <span className={styles.thinkingDot} />
                        <span className={styles.thinkingDot} />
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Token 用量标签 */}
            {contextUsage && !isThinking && messages.length > 0 && (() => {
              const lastMsg = messages[messages.length - 1]
              if (lastMsg.role !== 'agent') return null
              return (
                <div key="token-usage" className={styles.tokenUsage}>
                  上下文长度 <strong>{contextUsage.used.toLocaleString()}</strong> / {contextUsage.max.toLocaleString()} tokens
                  {contextUsage.truncated && <span style={{ color: '#f59e0b' }}>（已截断）</span>}
                  {contextUsage.suggest_new && <span style={{ color: '#ef4444' }}>· 建议新建对话</span>}
                </div>
              )
            })()}

            {isTyping && (
              <div className={styles.typingIndicator}>
                <ChatAvatar role="agent" thinking />
                <div className={styles.typingBubble}>
                  <span className={styles.typingDot} />
                  <span className={styles.typingDot} />
                  <span className={styles.typingDot} />
                </div>
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>

          {/* 对话定位导航区（浮在消息区域右侧） */}
          <div className={styles.msgNav} onMouseLeave={() => setHoveredQIdx(null)}>
            {questions.map((q, i) => (
              <div
                key={q.msgId}
                className={`${styles.msgNavDotWrap} ${i === activeQIdx ? styles.msgNavDotActive : ''} ${hoveredQIdx === i ? styles.msgNavDotHovered : ''}`}
                onMouseEnter={() => setHoveredQIdx(i)}
                onClick={() => {
                  const target = messagesRef.current?.querySelector(`[data-qmark="${q.msgId}"]`)
                  target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                }}
              >
                <div className={styles.msgNavDot} />
                {hoveredQIdx === i && (
                  <div className={styles.msgNavPreview} title={q.text}>
                    <span className={styles.msgNavPreviewText}>{q.text}</span>
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* 批量删除浮动操作栏 */}
          {effectiveSelectedGroups.size > 0 && (
            <div className={styles.batchBarWrap}>
              <BatchDeleteBar
                count={effectiveSelectedGroups.size}
                onDelete={() => setDeleteConfirmOpen(true)}
                onCancel={clearSelection}
                deleting={deleting}
              />
            </div>
          )}
        </div>
      )}

      {/* ===== 上下文水位横幅 ===== */}
      {contextBanner && (
        <div className={styles.contextBanner}>
          <span className={styles.contextBannerText}>
            {contextBanner.type === 'high_water'
              ? `上下文已使用 ${Math.round(contextBanner.usage.ratio * 100)}%（${contextBanner.usage.used.toLocaleString()} / ${contextBanner.usage.max.toLocaleString()} tokens）`
              : '当前对话上下文即将用完，建议新建对话'}
          </span>
          <button
            className={styles.contextBannerAction}
            onClick={() => {
              if (contextBanner.type === 'suggest_new') requestNewChat()
              setContextBanner(null)
            }}
          >
            {contextBanner.type === 'suggest_new' ? '新建对话' : '关闭'}
          </button>
        </div>
      )}

      {/* ===== 输入区域 ===== */}
      <div className={styles.inputArea}>
        {/* 已选文件 chips（mock 上传效果，未对接后端） */}
        {fileChips.length > 0 && (
          <div className={styles.fileChips}>
            {fileChips.map(chip => (
              <div
                key={chip.id}
                className={cn(
                  styles.fileChip,
                  chip.status === 'uploading' && styles.fileChipUploading,
                  chip.status === 'error' && styles.fileChipError,
                )}
              >
                <span className={styles.fileChipIcon}>
                  <Paperclip size={12} />
                </span>
                <span className={styles.fileChipBody}>
                  <span className={styles.fileChipName} title={chip.name}>
                    {chip.name}
                  </span>
                  <span className={styles.fileChipMeta}>
                    {chip.status === 'uploading' ? (
                      <span className={styles.fileChipUploadingText}>
                        <Loader2 size={11} className={styles.spin} />
                        上传中…
                      </span>
                    ) : chip.status === 'error' ? (
                      chip.errorMsg || '上传失败'
                    ) : (
                      `${formatSize(chip.size)} · 已就绪`
                    )}
                  </span>
                </span>
                <button
                  className={styles.fileChipRemove}
                  onClick={() => removeFileChip(chip)}
                  title="移除文件"
                  aria-label="移除文件"
                >
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className={styles.inputWrapper}>
          {/* 左侧：回形针 → 上传菜单（可拓展，未来可加"上传图片"等） */}
          <DropdownMenu open={uploadMenuOpen} onOpenChange={handleUploadMenuChange}>
            <DropdownMenuTrigger asChild>
              <button
                className={cn(styles.inputActionBtn, fileChips.length > 0 && styles.inputActionBtnActive)}
                title={fileChips.length > 0 ? '已有一个待发送文件，移除后可重新上传' : '添加内容'}
                disabled={isTyping}
              >
                <Paperclip size={16} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" side="top" className={styles.uploadMenu}>
              {UPLOAD_OPTIONS.map(opt => (
                <DropdownMenuItem
                  key={opt.key}
                  className={cn(styles.uploadOptionItem, fileChips.length > 0 && styles.uploadOptionLocked)}
                  onSelect={() => handleUploadOptionSelect(opt)}
                >
                  <opt.icon size={14} />
                  <span className={styles.uploadOptionLabel}>{opt.label}</span>
                  <span className={styles.uploadOptionHint}>
                    {fileChips.length > 0 ? '已有一个文件，请先移除' : opt.hint}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          <textarea
            ref={inputRef}
            className={styles.inputField}
            placeholder="输入消息，Enter 发送，Shift+Enter 换行..."
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            rows={1}
            disabled={isTyping}
          />
          <div className={styles.inputActions}>
            {isTyping ? (
              <button
                className={styles.stopBtn}
                onClick={handleStop}
                title="停止生成"
              >
                <Square size={15} />
              </button>
            ) : (
              <button
                className={styles.sendBtn}
                onClick={handleSend}
                disabled={!input.trim()}
                title="发送"
              >
                <SendHorizonal size={17} />
              </button>
            )}
          </div>
        </div>
        <div className={styles.inputHint}>
          {isTyping
            ? isNonStreamingMode
              ? '正在生成测试用例，请稍候...'
              : 'AI 正在回复...'
            : isConnected
              ? '已连接到服务端 · Enter 发送 · Shift+Enter 换行'
              : '服务端未连接 · 本地模式 · Enter 发送 · Shift+Enter 换行'}
        </div>
        {/* 隐藏的文件选择控件（由回形针按钮触发） */}
        <input
          ref={fileInputRef}
          type="file"
          accept=".docx,.md"
          className={styles.hidden}
          onChange={handleFileChange}
        />
      </div>

      {/* 批量删除二次确认弹窗 */}
      <CommonDialog
        open={deleteConfirmOpen}
        onOpenChange={v => { if (!deleting) setDeleteConfirmOpen(v) }}
        title="删除对话"
        description={`确定要删除选中的 ${effectiveSelectedGroups.size} 组问答吗？每组包含对应的用户提问和 AI 回复，删除后不可恢复。`}
        confirmText="删除"
        confirmVariant="danger"
        onConfirm={handleBatchDelete}
        confirmDisabled={deleting}
      >
        <div className="max-h-[180px] overflow-y-auto flex flex-col gap-1.5 pr-1">
          {deletePreview.items.map((text, i) => (
            <div
              key={i}
              className="flex items-center gap-2 px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-600 min-w-0"
            >
              <Trash2 size={12} className="text-slate-400 shrink-0" />
              <span className="flex-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">{text}</span>
            </div>
          ))}
          {deletePreview.more > 0 && (
            <div className="text-xs text-slate-400 text-center py-1">
              … 等共 {selectedUserQuestions.length} 条提问（每组包含对应的 AI 回复）
            </div>
          )}
        </div>
      </CommonDialog>
    </div>
  )
}
