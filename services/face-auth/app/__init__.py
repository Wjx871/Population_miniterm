"""Private, CPU-only face analysis service."""

import os

# OpenCV may print local model paths. Set this before service modules import cv2;
# not all supported Python wheels expose a runtime log-level setter.
os.environ["OPENCV_LOG_LEVEL"] = "SILENT"
