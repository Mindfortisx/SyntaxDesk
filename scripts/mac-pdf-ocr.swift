import Foundation
import PDFKit
import Vision
import AppKit
import ImageIO

struct OcrPageResult: Codable {
  let page: Int
  let text: String
}

struct OcrOutput: Codable {
  let totalPages: Int
  let processedPages: Int
  let pages: [OcrPageResult]
}

struct RenderOutput: Codable {
  let totalPages: Int
  let processedPages: Int
  let imagePaths: [String]
}

struct SingleImageOcrOutput: Codable {
  let text: String
}

/// 将 PDF 指定页按给定倍率渲染为白底 RGB 位图供 Vision OCR 识别。
func renderPageToCGImage(_ page: PDFPage, scale: CGFloat = 2.0) -> CGImage? {
  let bounds = page.bounds(for: .mediaBox)
  let width = max(1, Int(bounds.width * scale))
  let height = max(1, Int(bounds.height * scale))
  guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
        let ctx = CGContext(
          data: nil,
          width: width,
          height: height,
          bitsPerComponent: 8,
          bytesPerRow: 0,
          space: colorSpace,
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
    return nil
  }

  ctx.setFillColor(NSColor.white.cgColor)
  ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
  ctx.saveGState()
  ctx.scaleBy(x: scale, y: scale)
  page.draw(with: .mediaBox, to: ctx)
  ctx.restoreGState()
  return ctx.makeImage()
}

/// 调用 macOS 原生 Vision 框架对页面或选区位图执行高精度英文/中英识别并按阅读顺序排序。
func recognizeText(cgImage: CGImage, languages: [String] = ["en-US"]) throws -> String {
  var recognizedLines: [String] = []
  var requestErr: Error?

  let request = VNRecognizeTextRequest { req, err in
    if let err = err {
      requestErr = err
      return
    }
    guard let observations = req.results as? [VNRecognizedTextObservation] else { return }
    // 按从上到下、从左到右排列文本行（Vision 原点位于左下角）
    let sorted = observations.sorted { lhs, rhs in
      if abs(lhs.boundingBox.midY - rhs.boundingBox.midY) > 0.015 {
        return lhs.boundingBox.midY > rhs.boundingBox.midY
      }
      return lhs.boundingBox.minX < rhs.boundingBox.minX
    }
    for obs in sorted {
      if let top = obs.topCandidates(1).first {
        recognizedLines.append(top.string)
      }
    }
  }

  request.recognitionLevel = .accurate
  request.recognitionLanguages = languages
  request.usesLanguageCorrection = true

  let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
  try handler.perform([request])
  if let err = requestErr {
    throw err
  }
  return recognizedLines.joined(separator: "\n")
}

/// 输出命令行用法提示并以失败状态退出。
func printUsageAndExit() -> Never {
  FileHandle.standardError.write(Data("Usage: mac-pdf-ocr <ocr|render|ocr-image> <path> [outDirOrMaxPages] [maxPages]\n".utf8))
  exit(1)
}

let args = CommandLine.arguments
if args.count < 3 {
  printUsageAndExit()
}

let cmd = args[1]
let targetPath = args[2]
let encoder = JSONEncoder()

if cmd == "ocr-image" {
  let imgUrl = URL(fileURLWithPath: targetPath)
  guard let imgSrc = CGImageSourceCreateWithURL(imgUrl as CFURL, nil),
        let cgImage = CGImageSourceCreateImageAtIndex(imgSrc, 0, nil) else {
    FileHandle.standardError.write(Data("Failed to load image: \(targetPath)\n".utf8))
    exit(2)
  }
  // Apple Vision 要求宽高均大于 2px，过小选区直接返回空文本避免崩溃
  let text = (cgImage.width > 3 && cgImage.height > 3)
    ? try recognizeText(cgImage: cgImage, languages: ["en-US", "zh-Hans"])
    : ""
  let output = SingleImageOcrOutput(text: text)
  let data = try encoder.encode(output)
  FileHandle.standardOutput.write(data)
  exit(0)
}

let pdfPath = targetPath
guard let pdfDoc = PDFDocument(url: URL(fileURLWithPath: pdfPath)) else {
  FileHandle.standardError.write(Data("Failed to open PDF: \(pdfPath)\n".utf8))
  exit(2)
}

let totalPages = pdfDoc.pageCount

if cmd == "ocr" {
  let maxPages = args.count >= 4 ? (Int(args[3]) ?? 30) : 30
  let count = min(totalPages, max(1, maxPages))
  var pages: [OcrPageResult] = []
  for i in 0..<count {
    guard let page = pdfDoc.page(at: i), let cg = renderPageToCGImage(page, scale: 2.0) else {
      continue
    }
    let text = try recognizeText(cgImage: cg)
    pages.append(OcrPageResult(page: i + 1, text: text))
  }
  let output = OcrOutput(totalPages: totalPages, processedPages: count, pages: pages)
  let data = try encoder.encode(output)
  FileHandle.standardOutput.write(data)
} else if cmd == "render" {
  if args.count < 4 { printUsageAndExit() }
  let outDir = URL(fileURLWithPath: args[3])
  try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
  let maxPages = args.count >= 5 ? (Int(args[4]) ?? 15) : 15
  let count = min(totalPages, max(1, maxPages))
  var imagePaths: [String] = []
  for i in 0..<count {
    guard let page = pdfDoc.page(at: i), let cg = renderPageToCGImage(page, scale: 2.0) else {
      continue
    }
    let rep = NSBitmapImageRep(cgImage: cg)
    guard let png = rep.representation(using: .png, properties: [:]) else { continue }
    let fileUrl = outDir.appendingPathComponent(String(format: "page-%03d.png", i + 1))
    try png.write(to: fileUrl)
    imagePaths.append(fileUrl.path)
  }
  let output = RenderOutput(totalPages: totalPages, processedPages: count, imagePaths: imagePaths)
  let data = try encoder.encode(output)
  FileHandle.standardOutput.write(data)
} else {
  printUsageAndExit()
}
