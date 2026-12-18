from build123d import *

length = 120     # [80:200] frame end to motor centre
beam_w = 10      # [6:16]
beam_h = 9       # [6:16]
pad_d = 30       # [24:40] motor pad
pad_t = 4        # [3:6]
shaft = 8        # motor shaft clearance
motor_x, motor_y = 16, 19   # 2205-class motor screw pattern
screw = 3.2      # M3 clearance
root = 20        # [14:30] clamp block length at the frame end

# The arm lies flat on z = 0; the frame end is at x = 0 and the motor centre at x = length.
arm = Box(length - pad_d / 2 + 2, beam_w, beam_h, align=(Align.MIN, Align.CENTER, Align.MIN))  # stops at the motor pad
arm += Box(root, 2 * beam_w, beam_h, align=(Align.MIN, Align.CENTER, Align.MIN))
arm += Pos(length, 0, 0) * Cylinder(pad_d / 2, pad_t, align=(Align.CENTER, Align.CENTER, Align.MIN))
arm -= Pos(length, 0, 0) * Cylinder(shaft / 2, 3 * beam_h)
for sx in (-1, 1):
    for sy in (-1, 1):
        arm -= Pos(length + sx * motor_x / 2, sy * motor_y / 2, 0) * Cylinder(screw / 2, 3 * beam_h)
for x in (6, 15):   # M4 bolts into the frame
    arm -= Pos(x, 0, 0) * Cylinder(4.3 / 2, 3 * beam_h)
result = arm
