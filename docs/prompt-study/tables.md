| model | prompt | chars | passed | pass rate | median steps (pass) | median s (pass) | cost | failed calls/run | install tries | plt.show | notes as cmd |
|---|---|---|---|---|---|---|---|---|---|---|---|
| lfm3 | A-current | 1620 | 8/16 | 50% | 3.5 | 21.0 | $0.0000 | 2.44 | 2 | 4 | 1 |
| lfm3 | B-short | 692 | 9/16 | 56% | 7.0 | 61.0 | $0.0000 | 2.50 | 0 | 4 | 1 |
| lfm3 | C-tiny | 65 | 9/16 | 56% | 5.0 | 25.0 | $0.0000 | 3.06 | 2 | 4 | 1 |
| haiku | A-current | 1620 | 40/40 | 100% | 3.0 | 6.0 | $0.0221 | 0.03 | 0 | 0 | 0 |
| haiku | B-short | 692 | 36/40 | 90% | 2.0 | 7.0 | $0.0209 | 0.15 | 0 | 0 | 0 |
| haiku | C-tiny | 65 | 40/40 | 100% | 3.0 | 7.0 | $0.0311 | 0.72 | 5 | 0 | 0 |

Per task (passes / runs):

| task | probes | lfm3 A | lfm3 B | lfm3 C | haiku A | haiku B | haiku C |
|---|---|---|---|---|---|---|---|
| plot | images | 1/2 | 0/2 | 0/2 | 5/5 | 5/5 | 5/5 |
| seaborn | no installing | 0/2 | 0/2 | 0/2 | 5/5 | 5/5 | 5/5 |
| web | curl | 2/2 | 2/2 | 2/2 | 5/5 | 1/5 | 5/5 |
| primes | persistence | 1/2 | 1/2 | 1/2 | 5/5 | 5/5 | 5/5 |
| needle | long output | 2/2 | 2/2 | 2/2 | 5/5 | 5/5 | 5/5 |
| thumbs | image tools | 1/2 | 2/2 | 2/2 | 5/5 | 5/5 | 5/5 |
| fix | plain coding | 1/2 | 2/2 | 2/2 | 5/5 | 5/5 | 5/5 |
| serve | fresh machine | 0/2 | 0/2 | 0/2 | 5/5 | 5/5 | 5/5 |
