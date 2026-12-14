# Copyright 2020 Minivision
# SPDX-License-Identifier: Apache-2.0
"""Inference architecture adapted from Minivision's MiniFASNet.py (zhuying).

Source: Silent-Face-Anti-Spoofing, commit b6d5f04ad78778917853b25c778acef6d5626d15,
src/model_lib/MiniFASNet.py. The Apache-2.0 license is available at
https://www.apache.org/licenses/LICENSE-2.0. Adapted to expose only the two
admitted 80x80 classifiers while retaining their upstream state dictionary
keys, tensor shapes and forward operations.
"""

from torch import nn


_V1_KEEP = (
    32, 32, 103, 103, 64, 13, 13, 64, 26, 26, 64, 13, 13, 64, 52, 52, 64,
    231, 231, 128, 154, 154, 128, 52, 52, 128, 26, 26, 128, 52, 52, 128,
    26, 26, 128, 26, 26, 128, 308, 308, 128, 26, 26, 128, 26, 26, 128, 512, 512,
)
_V2_KEEP = (
    32, 32, 103, 103, 64, 13, 13, 64, 13, 13, 64, 13, 13, 64, 13, 13, 64,
    231, 231, 128, 231, 231, 128, 52, 52, 128, 26, 26, 128, 77, 77, 128,
    26, 26, 128, 26, 26, 128, 308, 308, 128, 26, 26, 128, 26, 26, 128, 512, 512,
)


class _ConvBlock(nn.Module):
    def __init__(self, in_channels, out_channels, kernel=1, stride=1, padding=0, groups=1):
        super().__init__()
        self.conv = nn.Conv2d(
            in_channels, out_channels, kernel, stride=stride, padding=padding, groups=groups, bias=False,
        )
        self.bn = nn.BatchNorm2d(out_channels)
        self.prelu = nn.PReLU(out_channels)

    def forward(self, x):
        return self.prelu(self.bn(self.conv(x)))


class _LinearBlock(nn.Module):
    def __init__(self, in_channels, out_channels, kernel=1, groups=1):
        super().__init__()
        self.conv = nn.Conv2d(in_channels, out_channels, kernel, groups=groups, bias=False)
        self.bn = nn.BatchNorm2d(out_channels)

    def forward(self, x):
        return self.bn(self.conv(x))


class _SqueezeExcitation(nn.Module):
    def __init__(self, channels):
        super().__init__()
        reduced = channels // 4
        self.avg_pool = nn.AdaptiveAvgPool2d(1)
        self.fc1 = nn.Conv2d(channels, reduced, 1, bias=False)
        self.bn1 = nn.BatchNorm2d(reduced)
        self.relu = nn.ReLU(inplace=True)
        self.fc2 = nn.Conv2d(reduced, channels, 1, bias=False)
        self.bn2 = nn.BatchNorm2d(channels)
        self.sigmoid = nn.Sigmoid()

    def forward(self, x):
        gate = self.bn1(self.fc1(self.avg_pool(x)))
        gate = self.sigmoid(self.bn2(self.fc2(self.relu(gate))))
        return x * gate


class _DepthWise(nn.Module):
    def __init__(self, channels, *, residual=False, se=False):
        super().__init__()
        c0, c1, c2, c3 = channels
        self.conv = _ConvBlock(c0, c1)
        self.conv_dw = _ConvBlock(c1, c2, 3, stride=1 if residual else 2, padding=1, groups=c1)
        self.project = _LinearBlock(c2, c3)
        self.residual = residual
        if se:
            self.se_module = _SqueezeExcitation(c3)

    def forward(self, x):
        out = self.project(self.conv_dw(self.conv(x)))
        if self.residual:
            if hasattr(self, "se_module"):
                out = self.se_module(out)
            return x + out
        return out


class _Residual(nn.Module):
    def __init__(self, keep, start, count, se):
        super().__init__()
        self.model = nn.Sequential(*(
            _DepthWise(keep[index:index + 4], residual=True, se=se and i == count - 1)
            for i, index in enumerate(range(start, start + 3 * count, 3))
        ))

    def forward(self, x):
        return self.model(x)


class _Flatten(nn.Module):
    def forward(self, x):
        return x.view(x.size(0), -1)


class _MiniFASNet80(nn.Module):
    def __init__(self, keep, *, se, dropout):
        super().__init__()
        self.conv1 = _ConvBlock(3, keep[0], 3, stride=2, padding=1)
        self.conv2_dw = _ConvBlock(keep[0], keep[1], 3, padding=1, groups=keep[1])
        self.conv_23 = _DepthWise(keep[1:5])
        self.conv_3 = _Residual(keep, 4, 4, se)
        self.conv_34 = _DepthWise(keep[16:20])
        self.conv_4 = _Residual(keep, 19, 6, se)
        self.conv_45 = _DepthWise(keep[37:41])
        self.conv_5 = _Residual(keep, 40, 2, se)
        self.conv_6_sep = _ConvBlock(keep[46], keep[47])
        self.conv_6_dw = _LinearBlock(keep[47], keep[48], 5, groups=keep[48])
        self.conv_6_flatten = _Flatten()
        self.linear = nn.Linear(512, 128, bias=False)
        self.bn = nn.BatchNorm1d(128)
        self.drop = nn.Dropout(dropout)
        self.prob = nn.Linear(128, 3, bias=False)

    def forward(self, x):
        x = self.conv2_dw(self.conv1(x))
        x = self.conv_3(self.conv_23(x))
        x = self.conv_4(self.conv_34(x))
        x = self.conv_5(self.conv_45(x))
        x = self.conv_6_dw(self.conv_6_sep(x))
        x = self.linear(self.conv_6_flatten(x))
        return self.prob(self.drop(self.bn(x)))


def build_reference(role):
    """Instantiate the 128-dimensional, three-class model for a fixed role."""
    if role == "minifasnet_v1se":
        return _MiniFASNet80(_V1_KEEP, se=True, dropout=0.75)
    if role == "minifasnet_v2":
        return _MiniFASNet80(_V2_KEEP, se=False, dropout=0.2)
    raise ValueError("unsupported MiniFASNet role")
