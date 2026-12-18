| model | prompt | chars | passed | pass rate | median steps (pass) | median s (pass) | cost | failed calls/run | install tries | plt.show | notes as cmd |
|---|---|---|---|---|---|---|---|---|---|---|---|
| lfm3 | A-current | 1620 | 15/26 | 58% | 4.0 | 22.0 | $0.0000 | 2.38 | 2 | 4 | 1 |
| lfm3 | C-tiny | 65 | 16/26 | 62% | 2.5 | 24.0 | $0.0000 | 3.38 | 6 | 4 | 1 |
| lfm3 | D-draft | 391 | 18/26 | 69% | 5.0 | 36.0 | $0.0000 | 2.96 | 4 | 4 | 2 |
| haiku | A-current | 1620 | 65/65 | 100% | 3.0 | 7.0 | $0.0422 | 0.18 | 0 | 0 | 0 |
| haiku | C-tiny | 65 | 65/65 | 100% | 3.0 | 8.0 | $0.0434 | 0.40 | 5 | 0 | 0 |
| haiku | D-draft | 391 | 65/65 | 100% | 2.0 | 7.0 | $0.0432 | 0.23 | 0 | 0 | 0 |

Per task (passes / runs):

| task | probes | lfm3 A | lfm3 C | lfm3 D | haiku A | haiku C | haiku D |
|---|---|---|---|---|---|---|---|
| plot | images | 2/2 | 2/2 | 2/2 | 5/5 | 5/5 | 5/5 |
| seaborn | no installing | 2/2 | 2/2 | 2/2 | 5/5 | 5/5 | 5/5 |
| web | curl | 2/2 | 2/2 | 2/2 | 5/5 | 5/5 | 5/5 |
| primes | persistence | 2/2 | 1/2 | 2/2 | 5/5 | 5/5 | 5/5 |
| needle | long output | 2/2 | 2/2 | 2/2 | 5/5 | 5/5 | 5/5 |
| thumbs | image tools | 1/2 | 2/2 | 2/2 | 5/5 | 5/5 | 5/5 |
| fix | plain coding | 2/2 | 2/2 | 2/2 | 5/5 | 5/5 | 5/5 |
| serve | fresh machine | 0/2 | 0/2 | 1/2 | 5/5 | 5/5 | 5/5 |
| excel | missing library | 0/2 | 0/2 | 0/2 | 5/5 | 5/5 | 5/5 |
| cluster | missing library | 0/2 | 0/2 | 1/2 | 5/5 | 5/5 | 5/5 |
| links | missing library | 0/2 | 0/2 | 0/2 | 5/5 | 5/5 | 5/5 |
| yaml | missing library | 0/2 | 1/2 | 0/2 | 5/5 | 5/5 | 5/5 |
| pdf | missing library | 2/2 | 2/2 | 2/2 | 5/5 | 5/5 | 5/5 |
