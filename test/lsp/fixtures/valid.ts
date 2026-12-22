interface Point {
  x: number;
  y: number;
}

/** Measures the distance to the origin. */
function measure(point: Point): number {
  return Math.hypot(point.x, point.y);
}

async function load(url: string): Promise<Point[]> {
  const response = await fetch(url);
  return (await response.json()) as Point[];
}

load("/points").then((points) => console.log(points.map(measure)));
