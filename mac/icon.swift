// Draws the app icon: a wall unit with its two arms, and an arrow going into its screen.
import AppKit
let size = 1024
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8, samplesPerPixel: 4,
                           hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
func color(_ hex: Int) -> NSColor { NSColor(srgbRed: CGFloat(hex >> 16 & 255) / 255, green: CGFloat(hex >> 8 & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: 1) }
func box(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ r: CGFloat) -> NSBezierPath { NSBezierPath(roundedRect: NSRect(x: x, y: y, width: w, height: h), xRadius: r, yRadius: r) }
func line(_ pts: [NSPoint], _ w: CGFloat, _ c: NSColor) {
    let p = NSBezierPath()
    p.move(to: pts[0]); pts.dropFirst().forEach { p.line(to: $0) }
    p.lineWidth = w; p.lineCapStyle = .round; p.lineJoinStyle = .round
    c.setStroke(); p.stroke()
}
let tile = box(100, 100, 824, 824, 185) // Apple's icon grid
NSGradient(starting: color(0x2B6FD6), ending: color(0x5AA2FF))!.draw(in: tile, angle: 90)
let arm = color(0xDCE9FB)
line([NSPoint(x: 372, y: 640), NSPoint(x: 236, y: 512)], 46, arm)
line([NSPoint(x: 652, y: 640), NSPoint(x: 788, y: 512)], 46, arm)
for x in [236.0, 788.0] { color(0xFFFFFF).setFill(); NSBezierPath(ovalIn: NSRect(x: x - 42, y: 470, width: 84, height: 84)).fill() }
color(0xFFFFFF).setFill(); box(352, 208, 320, 608, 62).fill()
color(0x14253F).setFill(); box(384, 240, 256, 544, 36).fill()
let glow = color(0x74E0A3)
line([NSPoint(x: 512, y: 650), NSPoint(x: 512, y: 420)], 50, glow)
line([NSPoint(x: 428, y: 496), NSPoint(x: 512, y: 412), NSPoint(x: 596, y: 496)], 50, glow)
line([NSPoint(x: 436, y: 330), NSPoint(x: 588, y: 330)], 50, glow)
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
