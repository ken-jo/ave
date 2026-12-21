interface Point { x: number; y: number }

export function unscaledAreaCaptureSize(start: Point, end: Point, zoomFactor: number) {
  return {
    width: Math.ceil(Math.abs(end.x - start.x) / zoomFactor),
    height: Math.ceil(Math.abs(end.y - start.y) / zoomFactor),
  };
}
