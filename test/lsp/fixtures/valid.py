import math
from dataclasses import dataclass


@dataclass
class Circle:
    """A circle around the origin."""

    radius: float


def measure_area(circle: Circle) -> float:
    """Return the area of the circle."""
    return math.pi * circle.radius**2


side = math.sqrt(measure_area(Circle(2.0)))
print(side)
