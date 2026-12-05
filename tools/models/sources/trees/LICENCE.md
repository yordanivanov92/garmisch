# Tree model sources

The tree models under this folder are by **Quaternius**, released under **CC0 1.0 Universal** (public domain
dedication, https://creativecommons.org/publicdomain/zero/1.0/). No attribution is required; the app credits them anyway
(Task 6). License_Standard.txt is the pack's own licence file, copied unchanged.

## Packs

1. "Stylized Nature MegaKit" (standard version), Quaternius,
   https://opengameart.org/content/stylized-nature-megakit, zip sha256 298f6732b872e4cf7b30e6e7abf9641c7f6dc6b326df37ac089533ed7e3d58c9.
   **Used**: every file in this folder comes from it.
2. "Textured Stylized Trees" (May 2020), Quaternius, https://opengameart.org/content/lowpoly-textured-trees,
   zip sha256 795469732f7ce424c0f132ccb8e8f92a73b0b18d070c40f0928afe62c10bd132. **Considered, not used**: nothing from
   it is in this folder or ships with the app. The measurement in tools/models/measureTreeScreen.ts showed the MegaKit
   meshes fit the triangle budgets (see the Task 6a report), and the impostors are baked from the same meshes.

## Files (sha256 of the files as committed)

| File | From the MegaKit | sha256 |
|---|---|---|
| Pine_5.gltf | unchanged | bb060ce1420af32dc996241078d36e4c991577397474aa64f4c691362c482cfa |
| Pine_5.bin | unchanged | 18982d7f6c430d1a42568d4ef62017398dedb1ddc60dfbab047f8cddea9cf797 |
| Pine_4.gltf | unchanged | d8978cfd5a29a22446b9277f1789f44c3f953fb6e29adb625a8f61c3dd032952 |
| Pine_4.bin | unchanged | 0a04c88f619924d9d4df10281e994da9d8e429c1a19fae2086ed6f1ebd1ba88a |
| Pine_1.gltf | unchanged | adc85a72e6f46f71317ca5f7630876bfb207f687427bc9e37cd97ec4af5f2cbc |
| Pine_1.bin | unchanged | 0cc0900d156359cab7028d87cd5d8897fbcb0479ddf1ddf524d5462c11e17af2 |
| DeadTree_1.gltf | unchanged | b7ca9e90cbd8e8e3b3b17fd9c8fd57184ebf4986ff433ee3f2212f37f3114469 |
| DeadTree_1.bin | unchanged | d623cfc5199a732cc988175fad149e8afcb84516df01a8dc1e378844019f408c |
| Leaf_Pine_C.png | unchanged (2048², 70 KB; the needle cards' alpha mask, read by the import) | 86f7ff7a214f5424de48d269568f36a15485e61c80677e426c7be9f45181eef9 |
| Bark_NormalTree_512.png | Bark_NormalTree.png (2048², sha256 f36e94fdd73255347325b998e02a0b2575fdf714b0315bfe5e8ff34bc8e13603) box-shrunk to 512² RGB | cc2d53ca18bc3de1dfda0dcda02b5d632d014389b49ac8cef108d1c058a0ccb3 |
| Bark_DeadTree_512.png | Bark_DeadTree.png (2048², sha256 8f055724c35f8e8c5685a505775b3b9ebfc6b4745308ef35ce1cfe6fd976153f) box-shrunk to 512² RGB | 804204e53084533adc19260ba3b12b47bf5bbd7b3e2e9f7d8cd1cfdf948b67d9 |
| License_Standard.txt | unchanged | 120710e542c3ebaf83856c4eb55b4a1e680593b39302eba7fdc5d942dfe78c58 |

The barks were shrunk by tools/models/copyTreeSources.ts so the repository does not carry the 2048² originals (the
import reads bark only as brightness at 256²). The other MegaKit models and textures are not used and not copied.
