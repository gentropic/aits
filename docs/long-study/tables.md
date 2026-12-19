# Long-session study: tables

| task | arm | rep | pass | steps | wall s | max prompt | masks | cut-offs | max same cmd | assistant % | end |
|---|---|---|---|---|---|---|---|---|---|---|---|
| project | lfm3@30000 | 0 | fail | 42 | 3602 | 45.9K | 12 | 18 | 7 | 92 | wall |
| project | lfm3@100000 | 0 | fail | 28 | 1768 | 39.6K | 0 | 12 | 10 | 88 |  |
| recall | lfm3@30000 | 0 | fail | 35 | 297 | 5.2K | 0 | 0 | 20 | 68 |  |
| recall | lfm3@100000 | 0 | fail | 46 | 312 | 4.7K | 0 | 0 | 17 | 85 |  |
| refactor | lfm3@30000 | 0 | PASS | 63 | 440 | 9.2K | 0 | 1 | 4 | 76 |  |
| refactor | lfm3@100000 | 0 | fail | 80 | 679 | 10.1K | 0 | 1 | 6 | 69 |  |
| project | lfm3@30000 | 1 | fail | 33 | 3603 | 49.6K | 14 | 18 | 5 | 90 | wall |
| project | lfm3@100000 | 1 | fail | 36 | 3603 | 65.1K | 0 | 24 | 6 | 92 | wall |
| recall | lfm3@30000 | 1 | fail | 45 | 306 | 4.4K | 0 | 0 | 20 | 85 |  |
| recall | lfm3@100000 | 1 | fail | 45 | 315 | 4.6K | 0 | 0 | 18 | 87 |  |
| refactor | lfm3@30000 | 1 | fail | 58 | 494 | 8.9K | 0 | 1 | 3 | 74 |  |
| refactor | lfm3@100000 | 1 | fail | 63 | 352 | 7.7K | 0 | 0 | 4 | 61 |  |

| task | arm | passes |
|---|---|---|
| project | lfm3@30000 | 0/2 |
| project | lfm3@100000 | 0/2 |
| recall | lfm3@30000 | 0/2 |
| recall | lfm3@100000 | 0/2 |
| refactor | lfm3@30000 | 1/2 |
| refactor | lfm3@100000 | 0/2 |
