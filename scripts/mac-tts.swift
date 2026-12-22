import Foundation
import AVFoundation

struct MacVoiceItem: Codable {
  let id: String
  let name: String
  let lang: String
  let quality: String
}

struct DaemonRequest: Decodable {
  let id: Int
  let cmd: String
  let voice: String?
  let text: String?
  let out: String?
  let rate: Double?
}

struct DaemonResponse: Encodable {
  let id: Int
  let ok: Bool
  let voices: [MacVoiceItem]?
  let bytes: Int?
  let error: String?
}

/// 输出简明中文错误信息到标准错误并以非 0 状态码退出。
func fail(_ message: String, code: Int32 = 1) -> Never {
  FileHandle.standardError.write(Data("\(message)\n".utf8))
  exit(code)
}

/// 输出命令行用法说明并退出。
func printUsageAndExit() -> Never {
  fail(
    "用法: mac-tts --list | --daemon | --voice <id> --text-file <utf8Path> --out <wavPath> [--rate <multiplier>]",
    code: 1
  )
}

/// 将 AVSpeechSynthesisVoiceQuality 映射为前端约定的字符串标识。
func qualityLabel(_ quality: AVSpeechSynthesisVoiceQuality) -> String {
  if quality == .premium {
    return "premium"
  }
  return "enhanced"
}

/// 收集本机已安装的英文增强/高清系统语音列表。
func collectEnhancedEnglishVoices() -> [MacVoiceItem] {
  return AVSpeechSynthesisVoice.speechVoices()
    .filter { voice in
      voice.language.lowercased().hasPrefix("en")
        && voice.quality.rawValue >= AVSpeechSynthesisVoiceQuality.enhanced.rawValue
    }
    .sorted { lhs, rhs in
      if lhs.quality.rawValue != rhs.quality.rawValue {
        return lhs.quality.rawValue > rhs.quality.rawValue
      }
      if lhs.language != rhs.language {
        return lhs.language < rhs.language
      }
      return lhs.name < rhs.name
    }
    .map { voice in
      MacVoiceItem(
        id: voice.identifier,
        name: voice.name,
        lang: voice.language,
        quality: qualityLabel(voice.quality)
      )
    }
}

/// 枚举本机已安装的英文增强/高清系统语音并输出 JSON 数组。
func listEnhancedEnglishVoices() {
  let voices = collectEnhancedEnglishVoices()
  let encoder = JSONEncoder()
  guard let data = try? encoder.encode(voices) else {
    fail("序列化语音列表失败", code: 2)
  }
  FileHandle.standardOutput.write(data)
}

/// 解析命令行键值参数。
func parseArgs(_ args: [String]) -> [String: String] {
  var result: [String: String] = [:]
  var i = 1
  while i < args.count {
    let key = args[i]
    if key == "--list" || key == "--daemon" {
      result[key] = "1"
      i += 1
      continue
    }
    if key.hasPrefix("--"), i + 1 < args.count {
      result[key] = args[i + 1]
      i += 2
      continue
    }
    printUsageAndExit()
  }
  return result
}

/// 将播放倍速倍率（默认 1.0）映射为自然的 AVSpeechUtterance 语速值。
func mapSpeechRate(multiplier: Double) -> Float {
  let clampedMultiplier = max(0.5, min(2.0, multiplier))
  let defaultRate = Double(AVSpeechUtteranceDefaultSpeechRate)
  let mapped = defaultRate * pow(clampedMultiplier, 0.85)
  return Float(
    max(
      Double(AVSpeechUtteranceMinimumSpeechRate),
      min(Double(AVSpeechUtteranceMaximumSpeechRate), mapped)
    )
  )
}

/// 按语音标识（失败时回退按名称）解析英文语音对象。
func resolveVoice(idOrName: String) -> AVSpeechSynthesisVoice? {
  if let byId = AVSpeechSynthesisVoice(identifier: idOrName) {
    return byId
  }
  return AVSpeechSynthesisVoice.speechVoices().first {
    $0.name == idOrName && $0.language.lowercased().hasPrefix("en")
  }
}

/// 监听 AVSpeechSynthesizer 结束或取消事件以补齐部分 macOS 版本不发送空 buffer 的情况。
final class SynthesizerCompletionDelegate: NSObject, AVSpeechSynthesizerDelegate {
  private let onDone: (Bool) -> Void

  init(onDone: @escaping (Bool) -> Void) {
    self.onDone = onDone
  }

  /// 语音合成正常结束时回调。
  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    onDone(false)
  }

  /// 语音合成被取消时回调。
  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    onDone(true)
  }
}

/// 单次合成结果结构体，供 CLI 与常驻守护进程模式共享。
struct SynthOutcome {
  let ok: Bool
  let bytes: Int
  let error: String?
  let code: Int32
  let needsReset: Bool
}

/// 使用给定的 AVSpeechSynthesizer 实例将文本合成并原子写入 16-bit PCM WAV 文件。
func synthesizeTextToWav(
  synthesizer: AVSpeechSynthesizer,
  voiceId: String,
  rawText: String,
  outPath: String,
  rateMultiplier: Double
) -> SynthOutcome {
  guard let voice = resolveVoice(idOrName: voiceId) else {
    return SynthOutcome(ok: false, bytes: 0, error: "未找到指定的 macOS 语音：\(voiceId)", code: 3, needsReset: false)
  }

  let text = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !text.isEmpty else {
    return SynthOutcome(ok: false, bytes: 0, error: "待合成文本为空", code: 5, needsReset: false)
  }

  let outUrl = URL(fileURLWithPath: outPath)
  let parentDir = outUrl.deletingLastPathComponent()
  do {
    try FileManager.default.createDirectory(at: parentDir, withIntermediateDirectories: true)
  } catch {
    return SynthOutcome(ok: false, bytes: 0, error: "无法创建输出目录：\(error.localizedDescription)", code: 6, needsReset: false)
  }

  let tempUrl = parentDir.appendingPathComponent(".\(outUrl.lastPathComponent).\(UUID().uuidString).tmp.wav")
  defer {
    try? FileManager.default.removeItem(at: tempUrl)
  }

  let utterance = AVSpeechUtterance(string: text)
  utterance.voice = voice
  utterance.rate = mapSpeechRate(multiplier: rateMultiplier)

  let stateLock = NSLock()
  var finished = false
  var cancelled = false
  var idleFallbackTriggered = false
  var totalFrames: AVAudioFrameCount = 0
  var lastBufferAt: Date?
  var writeError: String?
  var audioFile: AVAudioFile?

  /// 在回调中安全记录合成完成状态。
  func markFinished(wasCancelled: Bool = false) {
    stateLock.lock()
    if wasCancelled {
      cancelled = true
    }
    finished = true
    stateLock.unlock()
  }

  let delegate = SynthesizerCompletionDelegate { wasCancelled in
    markFinished(wasCancelled: wasCancelled)
  }
  synthesizer.delegate = delegate

  let timeoutSeconds: TimeInterval = 15.0
  // 正常 macOS 会由 didFinish 或零帧即时收口；仅老系统不触发回调时才启用 0.65s 静默兜底，防止高负载误截断长句
  let idleCompleteSeconds: TimeInterval = 0.65
  let deadline = Date().addingTimeInterval(timeoutSeconds)

  // macOS CLI 下部分系统语音不会触发空 buffer 或 didFinish，采用空帧 + delegate + 尾部静默三重收口
  synthesizer.write(utterance) { buffer in
    stateLock.lock()
    defer { stateLock.unlock() }
    if finished { return }

    guard let pcmBuffer = buffer as? AVAudioPCMBuffer else {
      if writeError == nil {
        writeError = "macOS 语音返回了无效的音频缓冲区"
      }
      finished = true
      return
    }

    if pcmBuffer.frameLength == 0 {
      finished = true
      return
    }

    do {
      if audioFile == nil {
        let wavSettings: [String: Any] = [
          AVFormatIDKey: kAudioFormatLinearPCM,
          AVSampleRateKey: pcmBuffer.format.sampleRate,
          AVNumberOfChannelsKey: pcmBuffer.format.channelCount,
          AVLinearPCMBitDepthKey: 16,
          AVLinearPCMIsFloatKey: false,
          AVLinearPCMIsBigEndianKey: false,
          AVLinearPCMIsNonInterleaved: false,
        ]
        audioFile = try AVAudioFile(
          forWriting: tempUrl,
          settings: wavSettings,
          commonFormat: pcmBuffer.format.commonFormat,
          interleaved: pcmBuffer.format.isInterleaved
        )
      }
      try audioFile?.write(from: pcmBuffer)
      totalFrames += pcmBuffer.frameLength
      lastBufferAt = Date()
    } catch {
      if writeError == nil {
        writeError = "写入 WAV 音频失败：\(error.localizedDescription)"
      }
      finished = true
    }
  }

  while Date() < deadline {
    stateLock.lock()
    let done = finished
    let frames = totalFrames
    let lastAt = lastBufferAt
    if !done, frames > 0, let lastAt = lastAt, Date().timeIntervalSince(lastAt) >= idleCompleteSeconds {
      finished = true
      idleFallbackTriggered = true
      stateLock.unlock()
      break
    }
    stateLock.unlock()
    if done { break }
    RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.02))
  }

  // 在锁内标记结束并释放 AVAudioFile 句柄，彻底杜绝与音频写入回调的数据竞争并确保 RIFF 头完整刷盘
  stateLock.lock()
  let didFinish = finished
  let wasCancelled = cancelled
  let triggeredIdleFallback = idleFallbackTriggered
  let errMsg = writeError
  let framesWritten = totalFrames
  finished = true
  audioFile = nil
  stateLock.unlock()

  // 保持 delegate 存活直到合成循环彻底结束
  withExtendedLifetime(delegate) {}
  synthesizer.delegate = nil

  if !didFinish {
    synthesizer.stopSpeaking(at: .immediate)
    return SynthOutcome(ok: false, bytes: 0, error: "macOS 语音合成超时（超过 15 秒）", code: 7, needsReset: true)
  }

  if triggeredIdleFallback {
    // 尾部静默兜底收口时主动停止旧 utterance 并要求重建合成器，防止延迟回调污染后续请求
    synthesizer.stopSpeaking(at: .immediate)
  }

  if wasCancelled && framesWritten == 0 {
    return SynthOutcome(ok: false, bytes: 0, error: "macOS 语音合成被取消", code: 7, needsReset: triggeredIdleFallback)
  }

  if let errMsg = errMsg {
    return SynthOutcome(ok: false, bytes: 0, error: errMsg, code: 8, needsReset: triggeredIdleFallback)
  }

  guard framesWritten > 0 else {
    return SynthOutcome(ok: false, bytes: 0, error: "macOS 语音合成未返回任何音频帧", code: 9, needsReset: triggeredIdleFallback)
  }

  let fileSize = (try? FileManager.default.attributesOfItem(atPath: tempUrl.path)[.size] as? Int) ?? 0
  guard fileSize > 44 else {
    return SynthOutcome(ok: false, bytes: 0, error: "生成的 WAV 音频文件异常（过小：\(fileSize) 字节）", code: 10, needsReset: triggeredIdleFallback)
  }

  do {
    if FileManager.default.fileExists(atPath: outUrl.path) {
      try FileManager.default.removeItem(at: outUrl)
    }
    try FileManager.default.moveItem(at: tempUrl, to: outUrl)
    return SynthOutcome(ok: true, bytes: fileSize, error: nil, code: 0, needsReset: triggeredIdleFallback)
  } catch {
    return SynthOutcome(ok: false, bytes: 0, error: "保存 WAV 文件失败：\(error.localizedDescription)", code: 11, needsReset: triggeredIdleFallback)
  }
}

/// 使用 AVSpeechSynthesizer 将文本文件合成并写入标准 16-bit PCM WAV 文件（单次 CLI 模式）。
func synthesizeToWav(voiceId: String, textFile: String, outPath: String, rateMultiplier: Double) {
  let textUrl = URL(fileURLWithPath: textFile)
  guard let rawText = try? String(contentsOf: textUrl, encoding: .utf8) else {
    fail("无法读取 UTF-8 文本文件：\(textFile)", code: 4)
  }
  let synthesizer = AVSpeechSynthesizer()
  let outcome = synthesizeTextToWav(
    synthesizer: synthesizer,
    voiceId: voiceId,
    rawText: rawText,
    outPath: outPath,
    rateMultiplier: rateMultiplier
  )
  if !outcome.ok {
    fail(outcome.error ?? "macOS 语音合成失败", code: outcome.code)
  }
}

/// 将单条 JSONL 响应写入标准输出并立即刷新缓冲。
func writeDaemonResponse(_ resp: DaemonResponse, encoder: JSONEncoder) {
  if let data = try? encoder.encode(resp) {
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
    fflush(stdout)
  }
}

/// 运行常驻 JSONL 守护模式，复用单一 Swift 进程与 AVSpeechSynthesizer 消除每次冷启动编译耗时。
func runDaemonLoop() {
  let decoder = JSONDecoder()
  let encoder = JSONEncoder()
  var synthesizer = AVSpeechSynthesizer()

  while let line = readLine(strippingNewline: true) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let req = try? decoder.decode(DaemonRequest.self, from: data) else {
      writeDaemonResponse(
        DaemonResponse(id: -1, ok: false, voices: nil, bytes: nil, error: "无效的 JSON 指令"),
        encoder: encoder
      )
      continue
    }

    if req.cmd == "list" {
      let voices = collectEnhancedEnglishVoices()
      writeDaemonResponse(
        DaemonResponse(id: req.id, ok: true, voices: voices, bytes: nil, error: nil),
        encoder: encoder
      )
      continue
    }

    if req.cmd == "synth" {
      guard let voiceId = req.voice, let text = req.text, let outPath = req.out else {
        writeDaemonResponse(
          DaemonResponse(id: req.id, ok: false, voices: nil, bytes: nil, error: "synth 指令缺少必要参数"),
          encoder: encoder
        )
        continue
      }
      let rateMultiplier = (req.rate != nil && req.rate!.isFinite && req.rate! > 0) ? req.rate! : 1.0
      let outcome = synthesizeTextToWav(
        synthesizer: synthesizer,
        voiceId: voiceId,
        rawText: text,
        outPath: outPath,
        rateMultiplier: rateMultiplier
      )
      if outcome.needsReset {
        // 超时或尾部静默兜底收口后重建合成器实例，防止残留状态污染后续请求
        synthesizer = AVSpeechSynthesizer()
      }
      writeDaemonResponse(
        DaemonResponse(
          id: req.id,
          ok: outcome.ok,
          voices: nil,
          bytes: outcome.ok ? outcome.bytes : nil,
          error: outcome.ok ? nil : outcome.error
        ),
        encoder: encoder
      )
      continue
    }

    writeDaemonResponse(
      DaemonResponse(id: req.id, ok: false, voices: nil, bytes: nil, error: "未知指令：\(req.cmd)"),
      encoder: encoder
    )
  }
}

let parsed = parseArgs(CommandLine.arguments)
if parsed["--daemon"] != nil {
  runDaemonLoop()
  exit(0)
}
if parsed["--list"] != nil {
  listEnhancedEnglishVoices()
  exit(0)
}

guard let voiceId = parsed["--voice"],
      let textFile = parsed["--text-file"],
      let outPath = parsed["--out"] else {
  printUsageAndExit()
}

let rateMultiplier: Double
if let rawRate = parsed["--rate"] {
  guard let val = Double(rawRate), val.isFinite, val > 0 else {
    fail("无效的 --rate 参数：\(rawRate)", code: 1)
  }
  rateMultiplier = val
} else {
  rateMultiplier = 1.0
}

synthesizeToWav(voiceId: voiceId, textFile: textFile, outPath: outPath, rateMultiplier: rateMultiplier)
