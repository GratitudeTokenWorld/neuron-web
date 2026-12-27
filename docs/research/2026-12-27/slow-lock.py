# Slow lock: square root mod a 256-bit prime per 32 bytes, chained; opening = one squaring. Python's pow() is C code: a rough native figure.
import time,os
p=2**256-189
while pow(2,p-1,p)!=1 or p%4!=3: p-=2
e=(p+1)//4; xs=[int.from_bytes(os.urandom(32),'big')%p for _ in range(4096)]
t=time.perf_counter(); prev=0
for x in xs:
    y=x^prev
    y%=p
    prev=pow(y if pow(y,1,p) else 1,e,p)
enc=(time.perf_counter()-t)/len(xs)
t=time.perf_counter()
for x in xs: x*x%p
dec=(time.perf_counter()-t)/len(xs)
mb=32768
print(f'lock {enc*1e6:.1f} us per 32 B = {enc*mb:.2f} s per MB = {enc*mb*1024/3600:.2f} h per GB on one core; open {dec*mb*1e3:.0f} ms per MB')
print(f'100 GB: {enc*mb*1024*100/3600/8:.1f} h on 8 cores; cheater, 50 questions in 50 different 1 MB parts: {enc*mb*50:.0f} core-seconds')
print('JS (measured before: 19.14 ms per 4 KB):',f'{19.14*256/1e3:.1f} s per MB, {19.14*256*1024/3.6e6:.1f} h per GB')
