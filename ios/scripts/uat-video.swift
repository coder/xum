// Frame analysis of a UAT screen recording (no ffmpeg on the Mac): motion segments, blank and
// flashing frames, per-event transition timing and the stability of pinned chrome regions.
//
//   swiftc -O -o uatvideo ios/scripts/uat-video.swift
//   uatvideo <video> <input.json> <output.json>
//
// input.json: {"recordStart": <unix s>, "ptWidth": 466, "ptHeight": 678, "offset": null,
//              "events": [{"t": <unix s>, "name": "..."}],
//              "regions": [{"name": "...", "start": <unix s>, "end": <unix s>, "x":..,"y":..,"w":..,"h":..}]}
import AVFoundation
import CoreVideo
import Foundation
import ImageIO

struct Event: Codable { var t: Double; var name: String }
struct Region: Codable { var name: String; var start: Double; var end: Double; var x, y, w, h: Double }
struct Input: Codable {
    var recordStart: Double
    var ptWidth: Int
    var ptHeight: Int
    var offset: Double?
    var events: [Event]
    var regions: [Region]
}

let args = CommandLine.arguments
// uatvideo frames <video> <out-dir> <t>...: JPEG stills at video times, for evidence.
if args.count >= 5, args[1] == "frames" {
    let gen = AVAssetImageGenerator(asset: AVURLAsset(url: URL(fileURLWithPath: args[2])))
    gen.requestedTimeToleranceBefore = .zero
    gen.requestedTimeToleranceAfter = .zero
    gen.maximumSize = CGSize(width: 800, height: 800)
    for t in args[4...] {
        guard let v = Double(t) else { continue }
        let (img, _) = try await gen.image(at: CMTime(seconds: v, preferredTimescale: 600))
        let url = URL(fileURLWithPath: args[3]).appending(path: String(format: "frame-%.3f.jpg", v))
        let dest = CGImageDestinationCreateWithURL(url as CFURL, "public.jpeg" as CFString, 1, nil)!
        CGImageDestinationAddImage(dest, img, [kCGImageDestinationLossyCompressionQuality: 0.5] as CFDictionary)
        CGImageDestinationFinalize(dest)
        print(url.path)
    }
    exit(0)
}
guard args.count == 4 else { fputs("usage: uatvideo <video> <input.json> <output.json>\n", stderr); exit(2) }
let input = try JSONDecoder().decode(Input.self, from: Data(contentsOf: URL(fileURLWithPath: args[2])))
let W = input.ptWidth, H = input.ptHeight

// Decode at point resolution so a region in points indexes the grid directly; frames are kept
// as half-resolution luma. Two passes (stats, then regions) keep memory flat on long runs.
// A directory instead of a video holds `<unix seconds>.png` stills from uat-sampler.py; their
// times are made relative to the first one, which the caller passes as recordStart.
var isDir: ObjCBool = false
FileManager.default.fileExists(atPath: args[1], isDirectory: &isDir)
let stills: [(Double, URL)] = isDir.boolValue ? try FileManager.default.contentsOfDirectory(atPath: args[1])
    .compactMap { n in n.hasSuffix(".png") ? Double(n.dropLast(4)).map { ($0, URL(fileURLWithPath: args[1]).appending(path: n)) } : nil }
    .sorted { $0.0 < $1.0 } : []
let asset = AVURLAsset(url: URL(fileURLWithPath: isDir.boolValue ? "/dev/null" : args[1]))
let track = isDir.boolValue ? nil : try await asset.loadTracks(withMediaType: .video).first
let natural = try await track?.load(.naturalSize) ?? .zero
let hw = W / 2, hh = H / 2

func decodeStills(_ body: (Double, [UInt8]) -> Void) {
    let t0 = stills.first?.0 ?? 0
    let space = CGColorSpaceCreateDeviceGray()
    for (t, url) in stills {
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil), let img = CGImageSourceCreateImageAtIndex(src, 0, nil),
              let ctx = CGContext(data: nil, width: hw, height: hh, bitsPerComponent: 8, bytesPerRow: hw, space: space,
                                  bitmapInfo: CGImageAlphaInfo.none.rawValue) else { continue }
        ctx.interpolationQuality = .low
        ctx.draw(img, in: CGRect(x: 0, y: 0, width: hw, height: hh))
        let ptr = ctx.data!.assumingMemoryBound(to: UInt8.self)
        body(t - t0, Array(UnsafeBufferPointer(start: ptr, count: hw * hh)))
    }
}

func decode(_ body: (Double, [UInt8]) -> Void) throws {
    if isDir.boolValue { decodeStills(body); return }
    let track = track!
    let reader = try AVAssetReader(asset: asset)
    let out = AVAssetReaderTrackOutput(track: track, outputSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: W, kCVPixelBufferHeightKey as String: H,
    ])
    reader.add(out)
    reader.startReading()
    while let sb = out.copyNextSampleBuffer() {
        guard let pb = CMSampleBufferGetImageBuffer(sb) else { continue }
        let t = CMSampleBufferGetPresentationTimeStamp(sb).seconds
        CVPixelBufferLockBaseAddress(pb, .readOnly)
        let base = CVPixelBufferGetBaseAddress(pb)!.assumingMemoryBound(to: UInt8.self)
        let bpr = CVPixelBufferGetBytesPerRow(pb)
        let pw = CVPixelBufferGetWidth(pb), ph = CVPixelBufferGetHeight(pb)
        var y = [UInt8](repeating: 0, count: hw * hh)
        for r in 0..<hh {
            let row = base + min(ph - 1, r * 2) * bpr
            for c in 0..<hw {
                let p = row + min(pw - 1, c * 2) * 4
                y[r * hw + c] = UInt8((Int(p[2]) * 299 + Int(p[1]) * 587 + Int(p[0]) * 114) / 1000)
            }
        }
        CVPixelBufferUnlockBaseAddress(pb, .readOnly)
        body(t, y)
    }
}

struct FrameStat { var t: Double; var diff: Double; var mean: Double; var std: Double }
var stats: [FrameStat] = []
var prev: [UInt8] = []
try decode { t, y in
    var sum = 0.0, sq = 0.0, d = 0.0
    for i in 0..<y.count {
        let l = Double(y[i]); sum += l; sq += l * l
        if !prev.isEmpty { d += abs(l - Double(prev[i])) }
    }
    let n = Double(y.count)
    let mean = sum / n
    stats.append(FrameStat(t: t, diff: prev.isEmpty ? 0 : d / n, mean: mean, std: max(0, sq / n - mean * mean).squareRoot()))
    prev = y
}

// Motion segments: frames that changed, merged across gaps under 120 ms.
struct Segment: Codable { var start: Double; var end: Double; var peakDiff: Double; var frames: Int }
var segs: [Segment] = []
let moveThr = 0.4
for (i, s) in stats.enumerated() where i > 0 && s.diff > moveThr {
    let begin = stats[i - 1].t
    if var last = segs.last, begin - last.end < 0.12 {
        last.end = s.t; last.peakDiff = max(last.peakDiff, s.diff); last.frames += 1
        segs[segs.count - 1] = last
    } else {
        segs.append(Segment(start: begin, end: s.t, peakDiff: s.diff, frames: 1))
    }
}

// Clock alignment: the offset that puts a motion onset just after the most events.
func score(_ off: Double) -> Double {
    var sc = 0.0
    for e in input.events {
        let v = e.t - input.recordStart - off
        if let s = segs.first(where: { $0.start >= v }), s.start - v < 1.5 { sc += exp(-(s.start - v) / 0.3) }
    }
    return sc
}
// Each relaunch blanks the screen right after its "launch" event: the best sync marker.
var blankRuns: [Double] = []
for s in stats where s.std < 3 { if let l = blankRuns.last, s.t - l < 1 { continue }; blankRuns.append(s.t) }
let launches = input.events.filter { $0.name == "launch" }.map { $0.t - input.recordStart }
var offset = input.offset ?? 0
var synced = false
if input.offset == nil, launches.count >= 2, blankRuns.count >= 2 {
    var best = 0, bestOff = 0.0
    for l in launches { for b in blankRuns {
        let off = l - b
        let hits = launches.filter { lt in blankRuns.contains { abs(lt - off - $0) < 1.5 } }.count
        if hits > best || (hits == best && abs(off) < abs(bestOff)) { best = hits; bestOff = off }
    } }
    if best * 2 >= launches.count { offset = bestOff; synced = true }
}
if input.offset == nil && !synced {
    var best = -1.0
    for k in stride(from: -10.0, through: 10.0, by: 0.02) {
        let s = score(k)
        if s > best + 1e-9 { best = s; offset = k }
    }
}
func videoTime(_ t: Double) -> Double { t - input.recordStart - offset }

func frameIndex(at v: Double) -> Int? {
    var lo = 0, hi = stats.count - 1
    guard hi >= 0, v >= stats[0].t else { return stats.isEmpty ? nil : 0 }
    while lo < hi { let m = (lo + hi + 1) / 2; if stats[m].t <= v { lo = m } else { hi = m - 1 } }
    return lo
}

// Transitions: the first motion after each interaction event.
struct Transition: Codable {
    var event: String; var eventVideoT: Double
    var latency: Double?; var duration: Double?; var peakDiff: Double?
    var blankFrames: [Double]; var flashFrames: [Double]
}
let interactive = ["open", "close", "show", "hide", "tap", "rotate", "refresh", "swipe", "send", "stop", "menu"]
var transitions: [Transition] = []
for e in input.events where interactive.contains(where: { e.name.lowercased().contains($0) }) {
    let v = videoTime(e.t)
    var tr = Transition(event: e.name, eventVideoT: v, latency: nil, duration: nil, peakDiff: nil, blankFrames: [], flashFrames: [])
    if let s = segs.first(where: { $0.start >= v - 0.05 && $0.start - v < 1.5 }) {
        tr.latency = s.start - v; tr.duration = s.end - s.start; tr.peakDiff = s.peakDiff
        if let a = frameIndex(at: s.start), let b = frameIndex(at: s.end) {
            let pre = stats[a].mean, post = stats[min(b + 1, stats.count - 1)].mean
            for i in a...b {
                if stats[i].std < 3 { tr.blankFrames.append(stats[i].t) }
                if abs(stats[i].mean - pre) > 30 && abs(stats[i].mean - post) > 30 { tr.flashFrames.append(stats[i].t) }
            }
        }
    }
    transitions.append(tr)
}

// Pinned regions: mean luma change against the first frame of the window, in levels (0..255).
struct RegionResult: Codable { var name: String; var frames: Int; var maxChange: Double; var p95Change: Double; var changedFrames: Int }
var regionResults: [RegionResult] = []
struct RegionWork { var r: Region; var a: Int; var b: Int; var x0, y0, x1, y1: Int; var ref: [UInt8]?; var changes: [Double] }
var work: [RegionWork] = input.regions.compactMap { r in
    guard let a = frameIndex(at: videoTime(r.start)), let b = frameIndex(at: videoTime(r.end)), b > a else { return nil }
    let x0 = max(0, Int(r.x / 2)), y0 = max(0, Int(r.y / 2))
    let x1 = min(hw, Int((r.x + r.w) / 2)), y1 = min(hh, Int((r.y + r.h) / 2))
    guard x1 > x0, y1 > y0 else { return nil }
    return RegionWork(r: r, a: a, b: b, x0: x0, y0: y0, x1: x1, y1: y1, ref: nil, changes: [])
}
if !work.isEmpty {
    var i = 0
    try decode { _, f in
        for k in work.indices where i >= work[k].a && i <= work[k].b {
            if work[k].ref == nil { work[k].ref = f; continue }
            let ref = work[k].ref!
            var d = 0.0
            for yy in work[k].y0..<work[k].y1 { for xx in work[k].x0..<work[k].x1 { d += abs(Double(f[yy * hw + xx]) - Double(ref[yy * hw + xx])) } }
            work[k].changes.append(d / Double((work[k].x1 - work[k].x0) * (work[k].y1 - work[k].y0)))
        }
        i += 1
    }
}
for w in work {
    let sorted = w.changes.sorted()
    regionResults.append(RegionResult(name: w.r.name, frames: sorted.count, maxChange: sorted.last ?? 0,
                                      p95Change: sorted.isEmpty ? 0 : sorted[Int(Double(sorted.count - 1) * 0.95)],
                                      changedFrames: w.changes.filter { $0 > 2 }.count))
}

struct Output: Codable {
    var naturalSize: [Double]; var frames: Int; var durationSeconds: Double; var meanFps: Double
    var offset: Double; var segments: Int; var blankFrames: [Double]
    var transitions: [Transition]; var regions: [RegionResult]
}
let dur = (stats.last?.t ?? 0) - (stats.first?.t ?? 0)
let result = Output(naturalSize: [natural.width, natural.height], frames: stats.count, durationSeconds: dur,
                    meanFps: dur > 0 ? Double(stats.count) / dur : 0, offset: offset, segments: segs.count,
                    blankFrames: stats.filter { $0.std < 3 }.map(\.t), transitions: transitions, regions: regionResults)
let enc = JSONEncoder()
enc.outputFormatting = [.prettyPrinted, .sortedKeys]
try enc.encode(result).write(to: URL(fileURLWithPath: args[3]))
print("frames \(stats.count), \(String(format: "%.1f", result.meanFps)) fps, offset \(String(format: "%.2f", offset)) s, \(segs.count) motion segments")
