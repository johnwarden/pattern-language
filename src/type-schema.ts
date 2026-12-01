// Bootstrap schema evaluated by the same interpreter and matcher as user code.
// The readable example is generated from this source by build.mjs.
export const TYPE_SCHEMA = `# Executable recursive schema for the portable pattern-description vocabulary.
# Recursive reference scope and semantic normalization remain decoder checks.
def reservedHead(h)
  match h == Type
    True -> False
    False -> h != String
  end
end
def ordinaryHead(h)
  match h
    (r :: ReservedSymbol) -> reservedHead(r)
    (:UnionType | :Struct | :Facet | :Literal | :Apply | :Postfix | :Fields | :OpenFields | :Repeat | :Row | :Sequence | :Collect | :Recursive | :Recur | :Union | :TreeGrammar | (:|)) -> False
    _ -> True
  end
end
def OrdinaryHead
  (type Symbol | ReservedSymbol) .where (h -> ordinaryHead(h))
end
def Index
  (type Int) .where (n -> n >= (0 :: Int))
end
def Data type NumericValue | String | Bool | Symbol | ReservedSymbol | (head :: Data)(fields... :: Data*,**)
def FieldPattern(p :: Type) type p | Repeat(p)
def FieldPack(p :: Type) type :Sequence(parts... :: p*) | :Fields(fields... :: FieldPattern(p)*,**) | :OpenFields(fields :: FieldPack(p),labels: Bool,positional: Bool)
def patternSymbol(s)
  match s
    :_ -> False
    _ -> True
  end
end
def PatternSymbol
  (type Symbol) .where (s -> patternSymbol(s))
end
# Type(Pattern(...)) remains so bootstrap text that still prints Type(...) validates; wrapType rewrites it to Struct.
def Pattern(t :: Type) type NumericValue | String | Bool | PatternSymbol | ReservedSymbol | Type(Pattern(t)) | :Struct(Pattern(t)) | :Facet(Pattern(t)) | :TreeGrammar(t) | :UnionType(first :: t,rest... :: t*) | :Literal(Data) | :Row(FieldPack(Pattern(t))) | :Collect(Pattern(t)) | :Apply(Pattern(t),FieldPack(Pattern(t))) | :Postfix(Pattern(t),Pattern(t)) | :Recursive(Pattern(t)) | :Recur(Index) | :Union(patterns... :: Pattern(t)*) | :|(Pattern(t))(Pattern(t)) | :where(Pattern(t))(PatternSymbol) | (head :: OrdinaryHead)(fields... :: FieldPattern(Pattern(t))*,**)
def TypeDescription Facet(type ReservedSymbol | :Recur(Index) | Type(Pattern(TypeDescription)) | :Struct(Pattern(TypeDescription)) | :Facet(Pattern(TypeDescription)) | :TreeGrammar(TypeDescription) | :UnionType(first :: TypeDescription,rest... :: TypeDescription*))
type TypeDescription
`;
