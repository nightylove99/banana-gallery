import { isGoogleExtendedAspectRatio } from '@/lib/image-generation-providers'

function ratioOptions(ratios: readonly string[]) {
  return ratios.map(value => (
    <option key={value} value={value}>
      {value === 'source' ? '跟随第一张参考图' : value === 'auto' ? '自动' : value}
    </option>
  ))
}

export function AspectRatioOptions({ ratios }: { ratios: readonly string[] }) {
  const extended = ratios.filter(isGoogleExtendedAspectRatio)
  if (!extended.length) return ratioOptions(ratios)

  return <>
    <optgroup label="常用比例">{ratioOptions(ratios.filter(ratio => !isGoogleExtendedAspectRatio(ratio)))}</optgroup>
    <optgroup label="超宽与超长">{ratioOptions(extended)}</optgroup>
  </>
}
