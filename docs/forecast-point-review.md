# Mid-mountain forecast point review

Computed 2027-01-02 for resorts that were still on the base coordinate after PR #95.

- Updated: 303
- Left on the current point: 3
- Updated, published base/summit not found: 104
- Updated, jump over 12 km from the current coordinate: 7

Flagged and skipped resorts stay on the current coordinate. They are listed below and in `docs/forecast-point-review.csv`.

## Left on the current point

| Resort | State | Status | Reason |
| --- | --- | --- | --- |
| Moose Mountain Ski Resort | Alaska | flagged | Moose Mountain is bus-served. OpenSkiMap lists no operating lifts, and OSM downhill pistes cannot be checked against a lift within 3 km. Left on the current coordinate. |
| Sky Valley Resort | Georgia | flagged | No OpenSkiMap downhill ski area matched this resort. |
| The Summit at Snoqualmie | Washington | skipped | The Wikipedia ski-area infobox lists the base as 2,610 ft at Summit East and the summit as 5,420 ft at Alpental. Those are different mountains. The seed coordinate is at Snoqualmie Pass, and no published base and summit pair for that base area was found. Combining the two mountains would invent a vertical, so the resort is omitted. |

## Large moves from the current coordinate

| Resort | Distance (m) | New elevation (ft) | Reason |
| --- | ---: | ---: | --- |
| Alpental | 987465 | 4299 | published base/summit missing; OpenSkiMap DEM range used; jump of 987465 m from the current coordinate |
| Ski Brule | 48111 | 1697 | published base/summit missing; OpenSkiMap DEM range used; jump of 48111 m from the current coordinate |
| Sipapu Ski Resort | 30187 | 8702 | jump of 30187 m from the current coordinate |
| Magic Mountain Ski Area | 16300 | 6919 | jump of 16300 m from the current coordinate |
| Willard Mountain | 13470 | 1158 | published base/summit missing; OpenSkiMap DEM range used; jump of 13470 m from the current coordinate |
| Meadowlark Ski Lodge | 13108 | 8873 | published base/summit missing; OpenSkiMap DEM range used; jump of 13108 m from the current coordinate |
| Teton Pass Ski Resort | 12767 | 6611 | published base/summit missing; OpenSkiMap DEM range used; jump of 12767 m from the current coordinate |

## Published base and summit not found

These points still sit on an OpenStreetMap lift at the OpenSkiMap DEM midpoint. They are applied, and listed here for review.

| Resort | State | New elevation (ft) |
| --- | --- | ---: |
| Alpental | Washington | 4299 |
| Alpine Valley Resort | Wisconsin | 975 |
| Asahidake | Hokkaido | 4347 |
| Attitash | New Hampshire | 1452 |
| Beech Mountain Resort | North Carolina | 5060 |
| Big Powderhorn Mountain | Michigan | 1404 |
| Bittersweet Ski Area | Michigan | 856 |
| Black Mountain | New Hampshire | 1733 |
| Blue Hills Ski Area | Massachusetts | 424 |
| Blue Knob | Pennsylvania | 2641 |
| Boston Mills | Ohio | 765 |
| Brandywine | Ohio | 744 |
| Brantling Ski Slopes | New York | 530 |
| Cannonsburg | Michigan | 795 |
| Cranmore Mountain Resort | New Hampshire | 1111 |
| Dry Hill Ski Area | New York | 834 |
| Eagle Point Resort | Utah | 9948 |
| Grand Geneva | Wisconsin | 901 |
| Hakuba Valley (Happo-One) | Nagano | 4262 |
| Hilltop Ski Area | Alaska | 632 |
| Holimont Ski Area | New York | 1920 |
| Hoshino Resorts Tomamu | Hokkaido | 2956 |
| Huff Hills Ski Area | North Dakota | 2017 |
| Hunt Hollow Ski Club | New York | 1534 |
| Kagura Ski Resort | Niigata | 4656 |
| Kamui Ski Links | Hokkaido | 1391 |
| King Pine | New Hampshire | 632 |
| Kiroro Resort | Hokkaido | 2841 |
| Kissing Bridge | New York | 1492 |
| Lee Canyon | Nevada | 8966 |
| Lost Trail - Powder Mtn | Montana | 7313 |
| Lotte Arai Resort | Niigata | 2644 |
| Madarao Mountain Resort | Nagano | 3763 |
| Maple Ski Ridge | New York | 664 |
| Massanutten Resort | Virginia | 2300 |
| McCauley Mountain Ski Center | New York | 2060 |
| Meadowlark Ski Lodge | Wyoming | 8873 |
| Mohawk Mountain | Connecticut | 1206 |
| Mount Bohemia | Michigan | 1054 |
| Mount Holly | Michigan | 1105 |
| Mount La Crosse | Wisconsin | 953 |
| Mount Peter Ski Area | New York | 924 |
| Mt. Brighton | Michigan | 1025 |
| Mt. Crescent Ski Area | Iowa | 1170 |
| Mt. Hood Skibowl | Oregon | 4334 |
| Mt. Spokane Ski and Snowboard Park | Washington | 4862 |
| Myoko Kogen (Akakura) | Niigata | 3031 |
| Myoko Suginohara | Niigata | 4390 |
| New Hermon Mountain | Maine | 315 |
| Niseko United | Hokkaido | 2457 |
| Nordic Mountain | Wisconsin | 1010 |
| Norway Mountain | Michigan | 1166 |
| Nozawa Onsen | Nagano | 3668 |
| Paoli Peaks | Kentucky | 679 |
| Pine Knob Ski Resort | Michigan | 1157 |
| Pine Mountain | Michigan | 1337 |
| Pleasant Mountain | Maine | 1147 |
| Pomerelle Mountain Resort | Idaho | 8189 |
| Porcupine Mountains Winter Sports Complex | Michigan | 1046 |
| Powder Ridge Park | Connecticut | 591 |
| Powder Ridge Ski Area | Minnesota | 1286 |
| Powderhorn | Colorado | 9005 |
| Ragged Mountain Resort | New Hampshire | 1642 |
| Red River | New Mexico | 9458 |
| Red River Ski Area | New Mexico | 9458 |
| Schuss Mountain at Shanty Creek | Michigan | 999 |
| Seven Oaks | Iowa | 995 |
| Shiga Kogen | Nagano | 4967 |
| Ski Big Bear | Pennsylvania | 989 |
| Ski Brule | Michigan | 1697 |
| Ski Granby Ranch | Colorado | 8753 |
| Ski Sundown | Connecticut | 775 |
| Ski Ward | Massachusetts | 439 |
| Snow Ridge | New York | 1537 |
| Snow Snake Mountain Ski Area | Michigan | 1129 |
| Snow Trails | Ohio | 1312 |
| Snowy Range Ski & Recreation Area | Wyoming | 9291 |
| Soda Springs | California | 7028 |
| Spring Mountain Ski Area | Pennsylvania | 377 |
| Stevens Pass Resort | Washington | 4701 |
| Sugar Mountain Resort | North Carolina | 4783 |
| Sunburst | Wisconsin | 1063 |
| Sundown Mountain | Iowa | 922 |
| Swain | New York | 1581 |
| Swiss Valley | Michigan | 1073 |
| Teton Pass Ski Resort | Montana | 6611 |
| The Highlands | Michigan | 1076 |
| Timber Ridge | Michigan | 830 |
| Treetops Resort | Michigan | 1204 |
| Trollhaugen | Wisconsin | 1033 |
| Tussey Mountain | Pennsylvania | 1483 |
| West Mountain | New York | 974 |
| Whaleback Mountain | New Hampshire | 1355 |
| White Pine Ski Area | Wyoming | 8875 |
| Whitecap Mountain | Wisconsin | 1591 |
| Whitetail Resort | Pennsylvania | 1322 |
| Wild Mountain Ski & Snowboard Area | Minnesota | 928 |
| Wildcat Mountain | New Hampshire | 2818 |
| Willard Mountain | New York | 1158 |
| Wisp | Maryland | 2785 |
| Wolf Creek Ski Area | Colorado | 11001 |
| Woods Valley Ski Area | New York | 794 |
| Yellowstone Club | Montana | 8516 |
| Zao Onsen | Yamagata | 4075 |

