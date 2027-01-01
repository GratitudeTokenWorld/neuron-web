from math import comb
def atleast(k,n,p): return sum(comb(n,i)*p**i*(1-p)**(n-i) for i in range(k,n+1))
print("DERIVED: chance that a file is unreadable when each holder is there with chance p (independent)")
for p in (.3,.5,.7,.9):
    print(p, "10 copies %.1e"%((1-p)**10), *("%d of %d (%.1fx) %.1e"%(k,n,n/k,1-atleast(k,n,p)) for k,n in((5,20),(8,32),(10,40),(10,50),(20,60),(10,30))))
print("DERIVED: share of people who must offer O GB so the network stays under 80%, if people store S GB on average")
for S in (.1,.3,.5,1):
    print(S, [(O, round(10*S/(.8*O),2)) for O in (10,12.5,25,50,100)])
