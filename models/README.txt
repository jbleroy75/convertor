Real-ESRGAN « realesr-general-x4v3 » (SRVGGNetCompact, ×4), © 2021 Xintao Wang, licence BSD-3-Clause
(LICENSE-Real-ESRGAN.txt). Source : https://github.com/xinntao/Real-ESRGAN/releases/tag/v0.2.5.0
  realesr-general-x4v3.pth      sha256 8dc7edb9ac80ccdc30c3a5dca6616509367f05fbc184ad95b731f05bece96292
  realesr-general-wdn-x4v3.pth  sha256 1641f8c4464b9f097c9fdda5589273713f67cf59f3d909e0bd688f0cee269dca

Export ONNX (opset 17, entrée « input » 1×3×H×W en 0..1, sortie « output » 1×3×4H×4W), après mélange
des poids comme le fait Real-ESRGAN (--denoise_strength) : alpha × x4v3 + (1 − alpha) × wdn-x4v3
  realesr-general-x4v3-leger.onnx  alpha = 0,3
  realesr-general-x4v3-fort.onnx   alpha = 1,0
Écart mesuré entre PyTorch et ONNX Runtime à l'export : < 2e-5.
