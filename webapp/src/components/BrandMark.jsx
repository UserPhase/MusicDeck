export default function BrandMark({ size = 28 }) {
  return (
    <img
      className="brand-mark"
      src={`${process.env.PUBLIC_URL || ""}/musicdeck-192.png`}
      width={size}
      height={size}
      alt=""
    />
  );
}
