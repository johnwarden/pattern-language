# Amendment to Fixed-Precisions Numbers Spec

1. Drop Int32 or Ratio64.
2. Drop the Int64 ad Float64 aliases. Instead, just define Int is a 64-bit int, and Float as a 64 bit float, and Ratio as a 128-bit ratio

The rules for mixed-type arithmetic operations are now derived from the following principles:

**Principles**:

- **Abstract Number Operations Principle**: user can define functions that work over the abstract Number, Real, and Complex types. So all basic math operations, including /, sqrt, ^, should be *defined* for all fixed-width types, NumericValues, and their combinations.
- When the programmer chooses to use a fixed-width type, that implies they want to limit the *size of the results* of operations using values of that width *when possible*
  - When there are two different widths of the same class (int32 and int64), the implication is the programmer means to limit to the *wider type*
    - Not applicable for now since we are only allowing one width of each class
  - When combining values of two different classes:
    - General rule is to use type with:
      - First: *larger absolute range* (e.g. Int + Float => Float, Ratio + Float => Float)
        - so less possibility of overflow, even if loss of precision.
      - Second: more precision
        - Int + Ratio => Ratio
  - When combining a value of a fixed-width type with a constant/NumericValue, Implied result type depends on Whether NumericValue is an Integer literal (IntegerValue) or Fractional literal, as well as the magnitude of the numeric value
    - So (x :: Int) * 1.5 => Float, but (x :: Int) + 2 => Int. 
      - But (x :: Int) + 2 ^ 100 => Float. This may not be possible to implement given our current refinements and overloading rules.
    - We'd want x * 0.5 to mean the same thing as x / 2 no matter the type of x
      - So we assume the programmer doesn't expect an Int result for division unless they divide *two values of type Int*
- Previously we said sqrt was defined only for floats. But based on the Abstract Numeric Operations principle it should be defined for ints too
  - Another reason is Consistency: `x ^ 1/2` should be the same as `sqrt(x)` 
- Previously we said that operations on Float and NumericValue, the NumericValue had to be exactly representable by a Float64 
  - But this also goes against the Abstract Numeric Operations principle. So `(x :: Float) * 1/3` should be a Float
- If a numeric value has a magnitude that is too large, the operation can be guaranteed not to fit (overflow or underflow)! 
  - It would be better if this was caught at *compile time*
        
        def +(UInt64)(IntegerValue .where x -> (x <= MAX_INT64) && (x >= -MAX_INT_64)
        def +(Float64)(NumericValue .where x -> (x <= (MAX_FLOAT64 - MIN_FLOAT64) && ...

- Previously we said integer division resulted in a Ratio. Let's change that to float
  Int / 2 => Float
  Int / Int => Int
- We can define // as ratio division. So 1 // 2 => Ratio. This is only defined over Integer or IntegerValue arguments.
- We can drop div operation. And let's drop flDiv for now too
- Keep % defined for combinations of Int or IntegerValue arguments

Here's a rough outline of the function signatures:

- Int ^ 2 => Int      # Integer positive exponent < 64. LATER: Float result if exponent >= 64?
- Int ^ -2 => Float   # > max negative float exponent
- Int ^ 2.5 => Float  # Fractional exponent < 64 and > max negative float exponent
- Int ^ Int => Int    # Todo: require refinement that second argument < 64?
- Int ^ Float => Float
- Int ^ Ratio => Float
- Float ^ Number => Float
- Ratio ^ 2 => Ratio
- Ratio ^ -2 => Ratio
- Ratio ^ 2.5 => Float
- Ratio ^ Int => Ratio
- Ratio ^ Float => Float
- Ratio ^ Ratio => Float

- Int + 2 => Int     # IntegerValue < (MAX_INT64 - MIN_INT64), > ...
- Int + 2.5 => Float
- Int + Int => Int
- Int + Ratio => Ratio
- Int + Float => Float
- Ratio + 2 => Ratio
- Ratio + 2.5 => Ratio
- Ratio + -2 => Ratio
- Ratio + Int => Ratio
- Ratio + Float => Float?
- Ratio + Ratio => Ratio

- Int / 2 => Float
- Int / -2 => Float
- Int / 2.5 => Float
- Int / Int => Int
- Int / Ratio => Ratio
- Int / Float => Float
- Ratio / 1 => Ratio
- Ratio / 2.5 => Ratio
- Ratio / -2 => Ratio
- Ratio / Int => Ratio
- Ratio / Float => Float # Because float64 magnitude can be well out of range for a ratio
- Ratio / Ratio => Ratio

- Int * 2 => Int
- Int * -2 => Int
- Int * 2.5 => Float
- Int * Int => Int
- Int * Ratio => Ratio
- Int * Float => Float
- Ratio * 2 => Ratio
- Ratio * 2.5 => Ratio
- Ratio * -2 => Ratio
- Ratio * Int => Ratio
- Ratio * Float => Float # Because float64 magnitude can be well out of range for a ratio
- Ratio * Ratio => Ratio


