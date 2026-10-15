import AppKit
let directory = CommandLine.arguments[1]
try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
for (size, name) in [(16,"icon_16x16"),(32,"icon_16x16@2x"),(32,"icon_32x32"),(64,"icon_32x32@2x"),(128,"icon_128x128"),(256,"icon_128x128@2x"),(256,"icon_256x256"),(512,"icon_256x256@2x"),(512,"icon_512x512"),(1024,"icon_512x512@2x")] {
    let image = NSImage(size: NSSize(width:size,height:size))
    image.lockFocus()
    let n = CGFloat(size)
    let rect = NSRect(x:n*0.04,y:n*0.04,width:n*0.92,height:n*0.92)
    NSColor(calibratedRed:0.10,green:0.15,blue:0.23,alpha:1).setFill()
    NSBezierPath(roundedRect:rect,xRadius:n*0.21,yRadius:n*0.21).fill()
    let path = NSBezierPath()
    path.move(to:NSPoint(x:n*0.25,y:n*0.77)); path.line(to:NSPoint(x:n*0.76,y:n*0.56)); path.line(to:NSPoint(x:n*0.52,y:n*0.45)); path.line(to:NSPoint(x:n*0.41,y:n*0.21)); path.close()
    NSColor.white.setFill(); path.fill()
    NSColor(calibratedRed:0.40,green:0.83,blue:0.69,alpha:1).setFill()
    NSBezierPath(ovalIn:NSRect(x:n*0.68,y:n*0.19,width:n*0.12,height:n*0.12)).fill()
    image.unlockFocus()
    let bitmap = NSBitmapImageRep(data:image.tiffRepresentation!)!
    try bitmap.representation(using:.png,properties:[:])!.write(to:URL(fileURLWithPath:"\(directory)/\(name).png"))
}
