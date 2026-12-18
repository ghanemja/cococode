"""
The shape the car task is graded against: bench/reference/car.stl is this script built with
build123d and exported as STL (regenerate it with the build123d kernel when the task changes).
Front of the car at x = 0, ground at z = 0, centred on y.
"""
from build123d import *

length, width = 120, 46
clear = 6            # ground clearance under the body
body_h = 20
wheel_d, wheel_w = 22, 8
axles = (25, 95)     # from the front

body = Pos(length / 2, 0, clear + body_h / 2) * Box(length, width, body_h)
body = fillet(body.edges().filter_by(Axis.X).group_by(Axis.Z)[-1], 8)
body = fillet(body.edges().filter_by(Axis.Y), 5)
for ax in axles:  # wheel arches
    body -= Pos(ax, 0, wheel_d / 2) * Rot(90, 0, 0) * Cylinder(wheel_d / 2 + 1.5, width + 2)

# cabin: 55 long at the bottom, 40 wide, 14 tall, starting 45 from the front, sloped windscreen and rear
with BuildPart() as cab:
    with BuildSketch(Plane.XZ.offset(-20)):
        Polygon((45, 0), (100, 0), (90, 14), (62, 14), align=None)
    extrude(amount=40)
cabin = Pos(0, 0, clear + body_h - 1) * cab.part
cabin = fillet(cabin.edges().filter_by(Axis.X), 3)

wheels = []
for ax in axles:
    for side in (-1, 1):
        wheels.append(Pos(ax, side * (width / 2 + 2 - wheel_w / 2), wheel_d / 2) * Rot(90, 0, 0) * Cylinder(wheel_d / 2, wheel_w))
result = body + cabin + wheels[0] + wheels[1] + wheels[2] + wheels[3]
