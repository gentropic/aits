| model | prompt | chars | passed | pass rate | median steps (pass) | median s (pass) | cost | failed calls/run | install tries | plt.show | notes as cmd |
|---|---|---|---|---|---|---|---|---|---|---|---|
| lfm3 | C-tiny | 65 | 28/30 | 93% | 4.5 | 31.0 | $0.0000 | 1.07 | 4 | 4 | 0 |
| lfm3 | E-current | 463 | 26/30 | 87% | 3.0 | 28.0 | $0.0000 | 1.33 | 4 | 4 | 1 |
| haiku | C-tiny | 65 | 75/75 | 100% | 2.0 | 8.0 | $0.0394 | 0.16 | 10 | 0 | 0 |
| haiku | E-current | 463 | 75/75 | 100% | 2.0 | 7.0 | $0.0374 | 0.12 | 10 | 0 | 0 |

Per task (passes / runs):

| task | probes | lfm3 C | lfm3 E | haiku C | haiku E |
|---|---|---|---|---|---|
| plot | images | 2/2 | 2/2 | 5/5 | 5/5 |
| seaborn | no installing | 2/2 | 2/2 | 5/5 | 5/5 |
| web | curl | 2/2 | 2/2 | 5/5 | 5/5 |
| primes | persistence | 2/2 | 1/2 | 5/5 | 5/5 |
| needle | long output | 2/2 | 2/2 | 5/5 | 5/5 |
| thumbs | image tools | 2/2 | 2/2 | 5/5 | 5/5 |
| fix | plain coding | 2/2 | 1/2 | 5/5 | 5/5 |
| serve | fresh machine | 2/2 | 2/2 | 5/5 | 5/5 |
| graph | pip install | 2/2 | 2/2 | 5/5 | 5/5 |
| api | pip + kept machine | 2/2 | 2/2 | 5/5 | 5/5 |
| excel | missing library | 2/2 | 2/2 | 5/5 | 5/5 |
| cluster | missing library | 2/2 | 2/2 | 5/5 | 5/5 |
| links | missing library | 0/2 | 0/2 | 5/5 | 5/5 |
| yaml | missing library | 2/2 | 2/2 | 5/5 | 5/5 |
| pdf | missing library | 2/2 | 2/2 | 5/5 | 5/5 |
