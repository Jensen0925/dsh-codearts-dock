"use strict";
/**
 * Browser half of the CodeArts and OfficeAce connector.
 *
 * Surfaces inside slots the Host already allocates:
 *
 *   • a settings page (`settings.section`) for credentials, the model
 *     catalog, and diagnostics;
 *   • an optional summary on the native Models page for this provider;
 *   • a credit chip beside the composer (`conversation.input.right`) for
 *     the selected Dock provider.
 *
 * The Host half manages gateway work and browser authorization. An optional
 * linked OfficeAce provider retains its independent accounts and credits.
 *
 * Authored in TypeScript and compiled as a plain Client module-table script:
 * React comes from the browser module table, with no bundler or duplicate
 * React install.
 */
window.__ModuleLoader__.load({
    id: 'dsh-codearts-dock',
    factory(require) {
        const module = { exports: {} };
        const exports = module.exports;
        Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
        const React = require('react');
        const h = React.createElement;
        const { useState, useEffect, useCallback, useRef, useMemo, useSyncExternalStore } = React;
        /** Route root served by the plugin's Host half. */
        const ROUTE = '/plugins/dsh-codearts-dock';
        /** Provider route this plugin owns; the chip only shows for these models. */
        const PROVIDER_ID = 'codearts-dock';
        const OFFICEACE_PROVIDER_ID = 'officeace-dock';
        /** Replaced by scripts/build-client.ts with package.json's version. */
        const PACKAGE_VERSION = '2.1.1';
        /**
         * Notifications that a credit reading became stale.
         *
         * The check-in runs on the settings page while the reading sits beside the
         * composer, in a different slot with its own polling. Claiming a bonus
         * changes the balance server-side, but nothing connected the two, so the
         * composer kept showing the pre-claim figure until its next five-minute
         * poll — the one moment the user is most likely to look at it is the moment
         * it is wrong.
         *
         * A module-level fan-out rather than a Host event: both halves already run
         * in this one module scope, so this needs no slot contract, survives hosts
         * that publish no event bus, and cannot outlive the bundle.
         */
        const creditListeners = new Set();
        /**
         * A change that happened before anyone subscribed.
         *
         * The two slots mount independently, so a claim can land before the
         * composer's effect has subscribed. Dropping the event would leave the
         * reading stale until its poll — the original bug, just harder to trigger.
         */
        let creditChangePending = false;
        /** Subscribe a reader; returns the unsubscribe for a cleanup function. */
        function onCreditsChanged(fn) {
            creditListeners.add(fn);
            // A late subscriber still owes a read for the change it missed.
            if (creditChangePending) {
                creditChangePending = false;
                try {
                    fn();
                }
                catch (error) {
                    console.error('[dsh-codearts-dock] credit listener failed', error);
                }
            }
            return () => { creditListeners.delete(fn); };
        }
        /** Tell readers to re-read; an initiating reader can keep its own awaited refresh. */
        function creditsChanged(exclude) {
            if (creditListeners.size === 0) {
                creditChangePending = true;
                return;
            }
            for (const fn of [...creditListeners]) {
                if (fn === exclude)
                    continue;
                try {
                    fn();
                }
                catch (error) {
                    // One broken subscriber must not stop the others, and must not make
                    // the action that changed the balance look like it failed.
                    console.error('[dsh-codearts-dock] credit listener failed', error);
                }
            }
        }
        /**
         * The settings-nav glyph.
         *
         * Embedded as a data URL rather than fetched from the package's icon file:
         * a Client module cannot import assets, and fetching at paint time would
         * leave the nav row blank until the request resolved. 64px covers 2x/3x
         * displays; the 128px source would add 26 KB for detail nobody can see at
         * a 16px edge.
         */
        const NAV_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAhdUlEQVR42l2aeZxcV3Xnzzn3bbV1VXf13upF6m5trcWWtRjjTdgWtsEmhhAGh8SEkAyBEMgwmSWQTCAZ+GRnkhD4AMnABAJxAAMONuANIS+yLNval5ZaavVSvVR3117v1XvvnjN/vKqWE/3Rn1JVvXr3nPs7y7vni/19NwGICAsoRADNgsLMCACCQggCAkKEAMwM0T9EAgARJkSFCgBYBAUUACOACCAiIgCIAIAAAAgCEBEIMJESYWZGImBGIAFCRARCAEFARGQEAIheg4p+DQEFSIABEEAQydBhEF0DIAAULY8AAIFBRCRaiAgjAiJEPwQIwoKIikhYAAABEJGFARCJRJrXNlcPACggzAJEyKwBgIiYGREFAEQwWtR1oxEJQQAQAViEog8QBUCQEQgAwWCQyGXRl6F5CQJGa4j+t+5LiJYlIohAooS1RBvCAgjStA+i70h0zRtWhRCts/lTACAtjws234kuBRQRQCBgZAACIUQtjMCREQgkHBjRHYhIQEAYBRGRQYAFAIlAZP13MdpCECFEYGDRSECEIMLS3Ae47vOmGf/hNSIiRreTSIogICKEBAjYdCK2fqPpMgUYXRxpQEgEGEQo2noBEWEARhAAJgQiasoOoXVXBBFAoegtij4SAGEAIQSSaFHY9B5KtN/S1CgRUaSudRsZRSKnReYJEgAQIiESAAILIAKCFmbh5qZp5kALgIhQFB0ooIAo8jJi5IDIVYgqujEhggCiaq46sqEpTAACDcAokXVCKCKw7nJCIiKlkAix6RsREdRNSUWeRWrFAogIAkaSBogUj4AQNny7N5saH2HPB0SD13cKBAAJEIBaKYBEtAi3BAAAwMzNHWhJhRAFBBhQEKipDMAoSwCgiFAkP2ntUJSkSCkRAYnCMFKPAFCUxIioGTkShVckBEEDg3JN1xtoIIIYgCKtn0CMvgvR/bXoSCRNSbT0xJFMIm0SMQBL5PQox4GIKEBsJjOKlkJEilAAQs3C3IwE0VG6AWkZSijSCgCEKMVFgoySESoK3ToIoGGIiAHSvFMrAhkAWICgmYcJDQZWAIDEwhhJRkSIQIQ1R/kYgQCAWABQEQIhsER+RlKklBtw4GlgtiwyDCWaOQwcJx2EdR0GikwAFGb2fWFRthOVHlIkHOURaYU7EBApAkABMCL/gkSJFpAQAQU0tzJflHsixUpLNs3EytzKsG/IIQBIJMKoEFEZptVgFTDu3L1p147xjmz2hcMvnXz9rGkqEQhCT1gUmVGys5LxWE+vncmUp6aCuguA2tfMrAwV2bAeHCwcScUA5FbtilaoovTUTFiILBoAOMqgrfoFiCDcFFWzPkRKFULSWhMpJGVYTi3AkU1DH/nQe7J9W89fdAc39NZrtRdeeLUzmwm1JxACACkDia10p7ZStZp2Syvumqt937SNzGA7kZQWS6BbUdSsd1H1IAOiCBQhahacZnERAMSoeWhlYWmGJQgzYzOjaWrpBwVEAAkECZCUYdZ9umnvxKc+9Ts/Owff+85CcaF8xy3g+o2GDkIdGpYR6oaywa+7gaf6M7WRUc5udFTKCXl8Zc7LnS6sTlcGdnUg2CtXa2Rg1CQIMxKJAAAbUcEEROb1SoQIJCB4XS3cKsORshAxsiUKB0RY/9M0kEzTZ+gfHvjkpz76T8+7V66UOi1DJy3bMZAIEYhYY9jRY5RXvd4Nybe9b2Ts9nQ9plZq4laU36C2XfaGW8fy59fOfP9CaaEc60yLoK7XgZpNTrQqA0EByBscCALSjISoEUJc75EQGVolYr1BYGYNQAiEKooyMgxlO5Wa/vAH33n0mnlhZrk3EdM1zWGzojkOqFgwsjHR3eF0b+x5x38e9RN8caY6Nx/WXR16FHjIGOcwZg86+z605/Q3T67lJdbV7lYrqCwAHakDEQyJOlFsViASAHpDzSeKQgMBAEWAmtUZFQtH3SOJYo7CxgDRLGLaToBqZLB7cMvE4z9Z64zH0ddRuRYkMsBJyo4bMne8eSCzCW+4u29hmefnV0LDMx00r/bChQ2qkEKDdcL321wvtTD29rHXvnqidq2iTFOAgQQFouxsiLAgMyBws6O63oUACl9va4RUsynWzGFAphF6DUEBFgRQpiXU7PxYS91zx/cPrrixeq2QMI04ok9gAaR9c8XggWHnQ7+5M7MRsgPp2XxNYl57PRk8f1Pi1Y3OfJ/4CQhAh14YelVVptFuvetq367eqy/NKwtAuBkJACBgAIFE7R02G9FWGwwiDEiICkgECEkhUegHqd7uW/7i9ysal5895l6bC4rFxspabTnv1yqmaYKAk054tSCZiNUbAG4ApOp1JsTBipWuUAMbH/rgzkN37puv5yv1ciol4Qt7Jv9pbPJcMe9NNvCoadt96U0bu25yzC7XrS6cTnlJSg/PwovXEEwRBIgeTEgZhhH1R1GXi/+ubURABCIBAgBlmIgKkIyYIajmXzy9dm1+7fVz3GiYthVLJbsmusJ6vZ5bCMq1SJaoiF0hX9BBDZAtU9qVCumDdwzfu2fUC9IuTwVazz/6pse+mHtl7nN5fTEIfNEEAAZaPcmNb5/42LbhA8CQuzzsbEoDiTADouioCAiLNlp5o/lE0up5hJQSVFp0LB5jBiBl2A4DuT5X1hqrX/zXVFs8nopDXAWul5+edeuulYh3DvQ7Gc8rlTgIAVhrQQ2i2WzotrIHZEpYvOfWXvKrk9XDhpk8+0Ty77785fPT55AViR0zE2IKsyYwltzZbx7/w48m/q6nc2NhORnOmqGEhiCKRJkEQSQMDBQEFqGo246ClQgVN0KwVCyZUZYDWqNpVdhqy3Tctnt83+6x4aH+ZCJtkikCnudVyoWV5dzpk2deeum1vBu0pdq5MBM10iToVht95dC0Gtq1Rrdes6F0fPWk0yVHvzv/uU8eKaw1EnYGCG3HCfxQAEBjrDPd290z/fprp3NHtg1PGGiXpjzmEIQFoVX9o4wAqAgZAIiivhoIRbBrx/bAg3J+GRk8MWOx7Pvfefc9d9xU883XrpR/9NLqWn7JqwU2qva2TDaVaIttOnBg2wMP/tLkmZcfe+KZq65mzaihslYxbWWVbI8TXUOVG+5fOb5yZiVRvfiN2p/9zjEglYwlWCD09QPveuvR54/Nz+QUIQbortXDUAuASVgqF2aXTyvDCDmwDEcppxFUiEgADGwmSEERAoo6YQHadO/tFx8/rJSqhGr/zTd84rf+U9G1/+FHV+dMOzuWvbLi+VOLRtggwIXEaruT7Ehkj71SI+3uv2Xif/73m3/wg0d9zy3ni7VybSidNFUQhrD9/vyqPTVZXZ1+3Pvbj7xuxkzDMJnJtq3Aq1eKpcJqceeNO9x6bWGxmlTmwbfeN+ZvLVT08ZnHVutTjpUBkIbvKRUAsw40EmJ35wQgASEJiiAqBDSMeMqre04iXmHz13/1He984ND//eGl51+ZlZ7OX/vfdx3oS37j1bnChbxRrBZO51bO58RWSpkbB4cbFZ2/vJZot+6+f+SWN6V++kzpyScX9280OgCtuvPgF46dDM9eebnx5Q+e1yCmaaOoarVy74P3ac35xaVMJl0s1xKpVC5f7+2gifaD2/DOH5z6wetLXx8cGQx8vba6ms22rxWqRsx20gkdaJWI9wBGJUoJIRIpy9HMViJR8eH3PvbwHbce/PSXXp7PFbv7ExP3jxY0FFKJU09dnHz8aOCtdt3Q279nXC4Vh0vxRCO2s7/3Y7fdACvG1x+/AMryw2Bxtj4UN8M1a/Ptq429R5ZK2R9/VmYuXo4n24ABCGOp1PT03MaRAdcN2to7OrvSoRnvSNub0hNJd+TfTn3n1ZnvxOzYyOgmUqpaqQ72dxcrNRV3nHRKEAylFEePNASAogwTSJmGWXL5I7/xrn17b/1vn302FTez/U7Hvq7nP/89L9Xfe+O28swceG7jaGA9YQRbimO/sjfx8+WrTx/b3PkL/bX+Yad2+7vzL74oIcczcSVhIArb9s7Olwr5Iw82gpOGKabhhByqmGm3ZSwn/vIrF+66+5ZSpRGPx/yGjlMyqIf/+srfrFVyfcMjgI1qpSaKQk0nTl8mhVKulOYWBcRo9p5EgEikSJmMWA/k4B17337/vX/4Z88NdVmL+dLQ/h3nnzo9dOhNPdv6A25YN2wx9bb2WJKq4WtHnjn91WODD9yZX5MvvfjPF2beVvGqXuLCQx83Tz93w7VX0r6fau9iY2J6/kd9C4f77dTxMFS+9ru2pKqrgZev1JU7snHk5ltv9kP2/YYvCBorlbr3fNUyY26t4vuN8krBjsf7R/o0S35moVopWzEbAFQi1qmsBCBwGEbuB9OyEqnP/uFv/+O3LszkCt7y2sA7dukNg2GIvLY68+yx5SfOx39auXL4mUvHj66tLmZ2DQ/etSUoz4ze/ZaFyzNHLj/Ohs7O3fmjF4+957fKMY5jrWvTbUs0cfHFPx1JdIw2+NL0+QvCWqEaGd6yslTo6Op5y333La3w/GJtNlefmS1OTy3Nz64qo61aWvKq1Rv37VaGSg90uhqr5Xp665DTmQoqtdDzVTLRq0CYtWVaLGIaVrmhP/ArD1rmwHe//6qjeOiW3ek9Y6e+8NXS888snytCWe3rG/R6Zp1ET6rSo6fdyksLtVNuLN3l9S723Lmn9uK1fH3h1q03zq/JsefD93y4dnWSMvtmXC88+c9dW/aNVutTF06cuu2e+y0wU4nYxtHhO+6+Y7VE5y/MrFT9qhUvemFueqawMNfwvZtuOzA22g/IiXS8mF9bmr7mVSv1/EpQqXLISGAM9Ha1d7TlV0p9fV0zufxaTWezmTtvvfmLX341oXhk187sxK5zj32veuxwaufBbCq9e289WPCcy33zl44tFs+6uoxI5lpbeno8+8L2rl/MbPuTQ2c+/+0L1y5v37Th1QX/8JPBmx657GaKl57OkAOpRIpQDGUs5eZijmHaZhD6oqhUqYSK9r73NmPbhlDrpadeOf7NH4tXRgQ/8MNQlyrBUq40MLSxvJavFEsaKZbN6MA3KtV6EHK1VjMMMwil3gju3r8jvxpeuXht+3277/jQmXMXL5SnVkKr37Dij3x0wcyN/8s3g5O5L5aDNVPFEZgFA16qN+YKF041vlbe+gfv2/nJ/c6jgXm2LdPDlAl3bcv4tnmy5jmJeMxKKBRSVm5hjsiu1cOh4d7A50qlypm0TAzv3NxRASosb7V/8ro7WxYRrTlkisUTI2ND9XL15rsOXb14/vQrx7jhC7NR9V0jqe20LKwsKpUCkRv37Dp+7IpqyxpD8ZONpzGz210qd/TGf+HXc89+eQPNxI/N/S8GI261ax0CECokZSLGQ/Enz38z8eOtxmBs50OB42DltfrAmJ7ofFMBZjo3nMjZads0DIIgCDrSme27dtVcV5DIMMIgYPQQoQEkAIZwEDRAtLAIQsOtW05safZatVTIzcwIsGmbWjdA0EAw/MAkJ9HWa3q1IKWCnt6Bp3/0cv+BHSvfnznzD/ENO/rTtvOu33UPPx52LRw4Ov/HIrZl2KH2yDCAkIhQQFhrUbF4cvrI/xt7+BOHP/ODt/15e9ucdfJU8em9/1JYsxansiZn4qYyEDMD/UY6efL4q+3d/e3ZpBYJvVppNrf0wxcKO8ZMouXDx72FGRX6zOh7PupwfjpXWK3YTspJtZGhUIuAJoWGX/N0wLGerBWLQ1DJJhISoqvidujJ9CqU2nON4u/81z2T+ZmFEzsGBxZn81MdqZGyO68su3l4KkCAogzWfnu6t7awWG8sJtxR/0c4/suD+cfd+aXK976pE/lNJsYzpqNYwrIbtoUQa7ONIB0zK6VqGGh3beHoP37XbO9m5rCwaOh6KOB5LjhdgVZdWRja/JYLrx4Pw9BUpuaAiJShjPH73owiEoa5E5cLa/WhPdvdug/prvzlcxvAdtKZMHllYGvyr3+3vn/z9qtXfwJIjbCCpKIHteh4SVCExSCz5Bd8v1Kdmd6179aFH5/zdqt73z9QmnQLZzcMD/WFSDGDADGoN8KG2ZWN9Xannn3qiO28vmF8r5NoQ0Ksr+kwJANZJbDhnfvZCVPHNx66d6FwBC+c0qxNqzEyHrr1RmW1ce1SharL+cLsUq2O6S3brVTSsUyNRggKGjkjQ5bXufdQvXYuAwtDbalkqb7G7Ie6TkggAhwdqDZPGaMDTdO0/GK+u31jBQrumWs3TZiPP6ZT1GfVqcOIx2xDh9qybcviaqV0/Ogp07B04OWuHNu9f9v4jo2bJobHdm4a2zG+ecfmyspk1h4bat+//NKF3p2/sJwvhIE06nz1dHlhqlEpoh1LGEsnJjUz0lXTiYVeAABox4OgUSvqJV0Yy+zaPHH+iUcn79l4j2JLAZFpGKaldUiATNE5djTFQaTm8Ma27aSZzDszn7xr9N9ek8WVvl3xrNRhpLc9CEIdaMMwOtraXa9WN6qWSQgqrNfCSq7mN1wkO2SuhY5tBX5llc5u6toHax4Xue/Gg7mjP+wZ34IKaitr1XJVKSRAGhjoHR3pdxzHcGJevebE40Gj3tHVtyxryR7uTmcfe+lpoMLm+KgKrKF3vG3zRz6kyxVURjTpiE7PAST0Ag7YNHWqY+OVpdc//NH2Yr7y3PnMxtEdPRTvijuWmI3ADYKg4dYLC7l6sUhIiUwmDP39t+yplMtO3AkI4slkvVwsVep7b7m71JgRqvZmRmClnOjdgoSp7lR7bzsoJBIAIEVIhEQkwoaiYqFomYChbyVsMDrPW8+FbiypNz02/S101/ZvefvS8y82rl5DJ4YEpjLCRiP0g8DzhblvdHDD5sGSa3Zt3v7I+2e1E/75Xxa73LaBrt7afKUnk/b9kMkvF0oaAl83AFVbV7cu1x986L6a67nlUm523q/ULp+dzHZl56avkNM2sf+A4qCzrVuFYMTTpKx6frUwt1grVogUAhjMMD+/yIxhSPE2Z3U18N1iJhUvLefGxoY15P3Au739na+ZT3yt8sNPjX349ct7jj3x7YFN47ViZXjntlqhGDQ8K2Zlejo9N1ycnL7/F7d+4L2Xn/3Oq08fMcdTN/aF/YFZ60jGujPps7OF0YxamF+0LavmVsStliorCum5J57tHujrHRy7eORw18YNa8vLBhtDQyMvP/fTtph12/4PlPM1Kx33DYNFlvNlXa0aphEdXhEqCHwc3Zr++B9t1ZrLxUru2tToaK9Xqt5/83BbrM9z5ib55/dYD7BYn7/09x9/y6dHUztzy5Nd/VRcuETkpbJxr+FdO3ehunzyrQ8nbvzMQ5/9y8knHjMeuOnOrbGeol91V8IbN/fnclWrPVH25xcXC7F4qjXJFda8spyfm752/MgLTiymOUwkU17ddWv1QNd3brg5aw/oRo2y7dqtkoHdb7pBEa1PWAhALItWl72fPZHjoAEkx4+8MLG1ryHW1797dDanersG3faZ5+tHblztpkX17WOPfebtX7pn43vn5gvgrD70QbzrUPXc8ddIKoNbxv29v/HkT3rrh+MH++/hVZ6+vOR3JCbstLKtsxdL22/JvnrimOuBaToadOtMm2OJhOf5bq0WuiEXG3Hb9H0/t7KYTaTvGvtlFABL8YY+b2kqrNeWnnkhGr+KiDCrRLyHCL16mJvz2/sH2KvnZufue/CtU1e9SmGpuMQDO/ToSHjhVHI6dW3DoXsWp4rTV68+sveD+8funilak5OqVOvbuOu2gbHb2m6618pu875ypkNnlmhuLb/QPrxr4uDugRPV12fKvenOLffTl77yBbdhhmGFWYuA7Th2LMYsOmgAMGiR0M9u6FnLl1lqv3v772fjN1YK+csJHW7pnHnmK8w+mWZzjgQAwCqZ6EFE0X7HhqEH/vpbqxfPXjt3IptN77v9LS8dPt2RNSYvtt3/MbueXz19rte4tbe4yXll+uRPrz61JZF+97a3h3pgctlfq2lz67A1nDn9F482astb7/LH7l6j1YlNj7w5eHL6zMvX+jKDu27rOV9/+l+/8VQ6nXUbeQYgQiIFiI1aMdW7KdU7WsvPJzrSi0vL5Hl/cP8nh1J3r66sTXn5tQNj5fmXci9+34q3ae2vD6FFQCUTvSJMymiUi70TdyS7N8y+8tPLk1cffNehctVeKSyHJefK2vZb3zY1evvWbW++u31T38xMsBqGT82dPn/plb2JtgPdA5s2jGaHx6588Yl4SOO7sr/8Jzp9YKmc6bv6hfLU4UsTm7b0trUPPxT+8R9/rhEk/HBVc2g4FjD4DT/0/Vhb94ab7qvMX2azUQpq22J9n/ulP03SzfOzqytQmRxPYKd56Tuf49BHwxDm9cNzAFHJRBcAkqLQdwvTk1vv+dWVyeNrubnF2elf++33v/zza0Gtwpw+diwmQx2pgwemV8OOgYWeoXB8XyZ5T+rMtsWT5Xn/qQuZ40vb0uMD1niiEVu95US9nc99LTf/pLljfHMf9O35QNc//OBvj/zsjJVg368ioN3WxkHQ3tmO5MTSvTMnnlpZmWw3O96/872/eeh/LK10Li+sLceDkwPaHOu/+pO/WzlzpH3TRFAtgAizADAigrBKJroQAQGU6ZTmp7QXDN/8jqWzz81eWyCpv/sDD7/60pRdqrSNbJqflounF6e///Pw3Kneu25eWeH5l4ur13pWpP9Kr3k2uPLa1CuXii9eSb527Vln9Wh8+qXsUHLzjsSWfY8MHp5/9At/9Q0nidAQQR1vT/dv3nT/ww8Q87lTpxu1pYFE/wNb3vfw3Z8YuPWOC9MVd7E+vQHODHBs64bcy49e+t7fdt90kMNGo7BMhiki0dk6CGJP10RzMCAIiF6lsPXgIwDG1PP/XKv7D3/w/fsPvucr/+fJSqU6fGD7wvJieXbWKJWNbHL84+/N+ZQ7fzXd5iS7s3UA2/fbE6vJ6Wr4arU2V94IvQf79m15IH149Tuf+aPPO6mYkYilunraejNOe4oCv3xlyQ5jW7t3jHfv6R+/obG1c9Wv4JFVDswrE2rVkWR3x/wz3zr71U8PHnoo3jd05bv/aCZS0TgQEKJDUezr2S0iIIhEzFoA/Hp5cNd9hCp3/tlSsfTQex8+9O5f//6/vHbhzFT/lmGVsH2vUpy6HDSKm3/jQX3TzrWFolWu5kqemYmhYSfa7Y4OKxlIb8UeTiQoMfftv/86hmwgK9syYrZh2nGO9ST7Roa2dHYNBqnEWpexZDXcK/XMizUv66wOYU2MZMy++uiXL37jb4YOHRr91Q+88on/EsUAhtHRNIqIAsC+nt3MQghIyCzCCEi+W84O7oqnulfnTy/NT924d//7fuv31iqpnz95fGVpzW5LxbLJRrVcnJ3v3t7X8+4D7mhffqFUX6kqhYZJIZKdtJWNbKqYZWWyKcsUE9k2VNI2nJiVAtPRGISNCgR1Br8s3opUltlHrS1KxxN6dXHyK3819+yPjXhbcqAvrFXd1YIZj4vWCOvDXhAA7OnaiQiICgQEmFD5gaeUHXh1O96e7hrTgTt37ZQS7753/tL+u95Vq8aunFpYuLbsVTzd8Cu5Bd1wu24ezj60h/aMrwZSK9fF9xwDTIVMRIoCYHLIUmQayompbosyllKkkIhALRXBq7HfIMOynYTS5dLSs0+e/9rXSnPz8e5+Dnx264jKsCwQ5iZVgIASPZFgb9dObiFYImIZ8aHuG2aWTzeCqjBr7SfahlI9O+uluaWZU3FHdu/ft2v/7V29Y8zJwFU6kFq1ml8u+4DWSLLkrOBonxocqYrpuQ3UvmWDY5NjK8sAy1S2wh6DTERfsM6GF6KTjMXjDujQnV+68tNnLz76WP7UObRjViwOSknDjfASbA5IGRG1iALCiHLp6doRTYJFRIAtldjYs28mf7LeKCAoIjMIKqadTnZsseKdgecWV2cCtxCPmx3dnen2rJNMAalyzV3Lr1VyC/W1ZTPGneNDXfv2pLbvwN4NYSId2o4Zj9sJ0zRMpZRpoDIpZpomM3p1vZZfPXV25ukj8y+fqCwuI2HntlH2GvXFvDKUEiJlcMTagGA0UI3MIbhuALSGqtGcXSkjmp9Gg4RYOlGvlsRHO9FtORkiJwganlsLApd1QzhEZIJQGYpsg8OGX6px4BpoxDrak/09sZ5e1ZFV6TRYDhgEWoPnhaWSv7jozueqC0ssqvu2W0bf90Bmy8jrv//nhdfOkmMLsxIiQEIKRINwC2XgiGYBRIWIPV0716d6EY3UwqKQtXBz46KBtmb2mUNCE5ogHgkKAghoEQ2CpCwrnrbiSVSoA88tlRrFkgQBkgEgiogMEw2TDFJOzEpm4j197du2dtz+ps4D20AaucPPT/3N1xrLK0CGEkFQwizAgoIRQRUN76g50VNI2Nezi1lacNb1CTEAIpIwcwt4EWAQsO32hl9kzc0vN0feusW7sDCgUlYiGW/vinW3W30dylQLTx8NfR+EjVjSSrQZ8TaViBl2jBRy4PvVkvbq2g/81QJoTYQkrX5TBEnWFxb9VaQiVEIRYV/PbrkOpuAbMbUmNAjAGqLqLcIACpqFI3qgRwFGiaaEAsgAClFYawkFFdjptNWW8gtl7fsiLFoQBJglmo0zkwAqU5k2mTYSiQ4BOBILi7QYxGh2h8KCAITUHLkjYU/XThCJQMmoPiMgy3WOBhBRKFoqax1tyHVMRa6PxQU0NWMsYnYAEFhrCTUaipQiogiWMogAVHRN1BKwNGGY/+BsaDGJ0blBExeNKMdo0I1kRMxmi/iCN27F+gsAJlJNxAA44hQi8AEJRQRBWFSE1UkTAmFCJGWgoZoUSURygYpQzwj00gAKkED+/e1amGEkZVTNPM+AiCDRJgAgGBJxhRL15xGxKetwaCswNCAKt6QlpEghAjNDC68FBITwOrGGIhhBVLiuyXUgQJoIgyAQCTJwC55sjqvXrVCkpDW6hmYct74gACAGiKCs26DWQaZWqRZhZBASFfUab6A517MWIBGAoBgt9ra10UCt1a+jsCwABAQtqIqagAa2eNqIAYWW1rHJLbdoxuiN1kqUQU2XRXuCCCgoLb4MmSMsSCLO9w24Ir4h4lusLVATWxUBQGpCf/BGUI0izhEirkRhC0qG1nN6FFtIhIItyyliIQWbwFzUjAIiABpNthARgBENAUHQkYmtZNrihaQJgq/TsNLiYNcl18zTTT1whGW0dlwQkEAhEBCLAAsrpEgT0CxUEctIIE0T1xFlQoowiJZcKdKi0QTjmngEgTAyRai3NDEsWWdE5d+n2nXW8TomjU0Se/1TaW5OM8s2gV5QIgwi0AIwI9QKQSlUQE3CNGKkKSKUERFI1p8EsJn5qYXdCmALLEMSMpCQcB3/aAYRvCG1NW0QaFGb1wHbN+p+3VQERS1IXkQAmVqHkgiEgAqVodT1CI4YNkBEFYFtEReP0cqay4b/D2MSdw2tNvuhAAAAAElFTkSuQmCC';
        /** Localisation text, with an English fallback per key. */
        const STRINGS = {
            'request.timeout': ['请求超时，请重试', 'Request timed out. Please retry.'],
            'request.tooLarge': ['响应过大，请缩小操作范围', 'Response is too large. Please reduce the operation scope.'],
            'account.fileTooLarge': ['账号文件不能超过 8 MiB', 'Account files cannot exceed 8 MiB.'],
            'request.invalidResponse': ['服务返回了无效响应', 'The server returned an invalid response.'],
            'request.hostUnavailable': ['宿主连接暂未就绪，请稍后重试；若持续出现，请确认插件已启用并刷新宿主页面。', 'The host connection is not ready. Retry shortly; if this persists, check that the plugin is enabled and reload the host.'],
            'request.hostUnauthorized': ['宿主会话验证失败，请刷新宿主页面后重试。', 'The host session could not be verified. Reload the host and retry.'],
            'request.hostForbidden': ['宿主拒绝访问，请检查当前会话权限后重试。', 'The host denied access. Check the current session permissions and retry.'],
            'pool.autoSwitch': ['自动切换', 'Automatic switching'],
            'pool.rewards': ['积分与签到', 'Credits and check-in'],
            'pool.scopeInfo': ['操作范围', 'Scope'],
            'pool.autoSwitchLabel': ['账号池自动切换', 'Automatic account switching'],
            'pool.memberCount': ['已入池 {selected} / {total}', '{selected} / {total} in pool'],
            'pool.member': ['将{name}加入自动切换账号池', 'Include {name} in the automatic account pool'],
            'pool.autoWhat': ['开启后只影响新请求：明确的账号额度不足或账号级限流，且尚未开始回复时，才会切到已勾选账号重试。网络错误、模型繁忙、权限或上下文错误不会触发；已有回复不会重发。', 'When enabled, only new requests are affected: an explicit account credit limit or account-level rate limit can retry on a checked account before any reply starts. Network errors, model busy, permission or context errors do not trigger a switch; partial replies are never replayed.'],
            'pool.autoOff': ['已关闭：新请求继续使用当前账号；检查和签到仍覆盖全部账号。开启时保留已有选择；若没有有效成员，会先将当前账号加入池。', 'Off: new requests keep using the current account; checks and check-ins still cover every account. Existing selections are retained when enabled; if none are valid, the current account is added first.'],
            'pool.autoOn': ['仅使用勾选账号，并至少保留一个入池账号；池内当前账号优先。需要备用切换时，再勾选其他账号。', 'Only checked accounts participate; keep at least one in the pool, and the current pool member is preferred. Select another account to enable failover.'],
            'pool.autoEmpty': ['没有有效的入池账号；请勾选至少一个账号。', 'No valid pool account. Select at least one account.'],
            'pool.autoExcluded': ['本机默认账号未入池，新请求仅使用勾选账号。', 'The local default is outside the pool. Only checked accounts serve new requests.'],
            'pool.autoEnvironment': ['环境变量凭证优先，本机账号切换已暂停。', 'Environment credentials take priority. Local switching is paused.'],
            'pool.environmentFallback': ['环境变量凭证不可用，已回退到「{account}」。本机账号切换仍暂停。', 'Environment credentials were unavailable. Using {account} instead. Local switching remains paused.'],
            'pool.environment': ['环境凭证', 'Environment'],
            'pool.localClient': ['码道客户端', 'CodeArts client'],
            'pool.verifyModel': ['候选账号将在发送前核对模型和预算', 'Candidate models and budgets are checked before sending'],
            'pool.preferred': ['新请求首选 {account}', 'New requests prefer {account}'],
            'pool.backups': ['{count} 个备用', '{count} backups'],
            'pool.noBackup': ['暂无备用，勾选其他账号即可添加', 'No backup. Check another account to add one.'],
            'pool.addBackup': ['暂无备用，请先添加其他账号', 'No backup. Add another account first.'],
            'pool.noReady': ['入池账号均在冷却中，请稍后重试', 'All members are cooling down. Try again shortly.'],
            'pool.noneReady': ['备用账号暂不可用', 'Backups temporarily unavailable'],
            'pool.backup': ['备用', 'Backup'],
            'pool.outside': ['未入池', 'Outside pool'],
            'pool.cooling': ['冷却中', 'Cooling down'],
            'pool.saved': ['本机默认', 'Local default'],
            'pool.joinActivate': ['加入并切换', 'Join and switch'],
            'pool.joinTo': ['将{account}加入账号池并设为首选', 'Add {account} to the pool and make it preferred'],
            'pool.joined': ['「{account}」已入池并设为首选', 'Added {account} to the pool as preferred'],
            'pool.undo': ['撤销切换', 'Undo switch'],
            'pool.undone': ['已恢复切换前的选择', 'Previous selection restored'],
            'pool.undoFailed': ['无法撤销切换，{error}', 'Could not undo switch. {error}'],
            'pool.recent': ['全局最近请求 · {account} · {time}', 'Latest request across chats · {account} · {time}'],
            'pool.rule': ['所有对话共享首选账号。手动切换只影响新请求。', 'The preferred account is shared by all chats. Switching only affects new requests.'],
            'pool.info': ['切换规则', 'Switching rules'],
            'pool.autoSaving': ['保存账号池设置…', 'Saving account pool…'],
            'pool.autoFailed': ['保存账号池设置失败', 'Could not save account pool settings'],
            'pool.lastSwitch': ['全局上次自动选择 · {from} → {to} · {reason}', 'Last automatic selection across chats · {from} → {to} · {reason}'],
            'pool.reason.selection': ['本机默认账号未入池', 'Local default outside the pool'],
            'pool.reason.insufficient': ['账号额度不足', 'Account credit limit'],
            'pool.reason.rate_limited': ['账号限流', 'Account rate limit'],
            'pool.unknownAccount': ['原账号', 'Previous account'],
            'auth.keys': ['AK / SK', 'AK / SK'],
            'auth.browser': ['浏览器授权', 'Browser authorization'],
            'auth.hint': ['在华为云官方页面登录并授权，返回后会验证连接并自动添加账号。', 'Sign in and authorize on the official Huawei Cloud page. The connection is verified before the account is added.'],
            'auth.safety': [
                '驿站是非官方插件。请仅登录本人有权使用的账号，授权信息将以明文保存在宿主本机。',
                'Dock is an unofficial plugin. Only sign in with an account you are authorized to use. Authorization data is saved in plain text on this host.',
            ],
            'auth.open': ['打开浏览器授权', 'Authorize in browser'],
            'auth.openSignIn': ['打开华为云登录页', 'Open Huawei Cloud sign-in page'],
            'auth.switchAccountHint': ['授权会沿用浏览器中已登录的华为云账号。如需添加其他账号，请打开华为云登录页，在华为云页面手动退出当前账号并登录其他账号，再返回插件重新授权。', 'Authorization uses the Huawei Cloud account already signed in to your browser. To add another account, open the Huawei Cloud sign-in page, manually sign out on the Huawei Cloud website and sign in to another account, then return to the plugin and authorize again.'],
            'auth.switchPendingHint': ['若授权页自动进入原账号，请先取消本次授权，再打开华为云登录页，在华为云页面手动退出当前账号并登录其他账号，返回插件重新授权。', 'If the authorization page signs you into the existing account, cancel this authorization first. Then open the Huawei Cloud sign-in page, manually sign out on the Huawei Cloud website and sign in to another account, and return to the plugin to authorize again.'],
            'auth.opening': ['正在打开授权页…', 'Opening authorization…'],
            'auth.reopen': ['重新打开授权页', 'Reopen authorization page'],
            'auth.waiting_browser': ['等待浏览器授权，请在打开的华为云页面完成登录。', 'Waiting for authorization. Complete sign-in on the Huawei Cloud page.'],
            'auth.exchanging': ['已收到授权，正在验证连接并添加账号…', 'Authorization received. Verifying the connection and adding the account…'],
            'auth.complete': ['浏览器授权成功，账号已添加。', 'Browser authorization succeeded. Account added.'],
            'auth.updated': ['该账号已添加过，已更新授权凭证。', 'This account was already added. Authorization credentials updated.'],
            'auth.cancelled': ['已取消本次授权。', 'Authorization cancelled.'],
            'auth.timeout': ['授权已超时，请重新打开浏览器授权。', 'Authorization timed out. Start again.'],
            'auth.failed': ['浏览器授权失败，请重试。', 'Browser authorization failed. Try again.'],
            'auth.cancel': ['取消授权', 'Cancel authorization'],
            'auth.refreshFailed': ['账号已添加，列表刷新失败，请手动刷新。', 'Account added, but the list could not refresh. Refresh it manually.'],
            'auth.blocked': ['若浏览器未自动打开，请点击下方链接继续授权。', 'If the browser did not open automatically, use the link below.'],
            'activity.action.account.autoswitch': ['自动选择备用账号', 'Automatically selected a backup account'],
            'cap.batch': ['测试启用模型', 'Test enabled models'],
            'cap.choose': ['批量测试范围', 'Batch test scope'],
            'cap.filtered': ['筛选内已启用', 'Enabled in results'],
            'cap.all': ['全部已启用', 'All enabled'],
            'cap.start': ['开始测试', 'Start test'],
            'cap.retry': ['仅重试失败模型', 'Retry failed models'],
            'cap.counts': ['成功 {passed} · 失败 {failed}', '{passed} passed · {failed} failed'],
            'cap.failures': ['查看失败原因', 'Review failures'],
            'cap.requestCount': ['将发送 {count} 次文本请求，可能消耗积分或产生费用。', 'Sends {count} text requests. Tests may use credits or incur charges.'],
            'cap.account': ['测试账号', 'Test account'],
            'cap.current': ['当前凭证', 'Current credentials'],
            'cap.draft': ['本次使用未保存的配置，测试不会保存修改。', 'Tests use your draft without saving it.'],
            'cap.failed': ['未通过', 'Failed'],
            'cap.empty': ['当前筛选中没有已启用且兼容的模型。', 'No enabled, compatible models match these filters.'],
            'cap.unverified': ['请先在账号页连接账号，再测试模型。', 'Connect an account before testing models.'],
            'cap.accountUnknown': ['暂时无法确认测试账号，请刷新模型目录后重试。', 'The test account is unavailable. Refresh the catalog and try again.'],
            'cap.confirmChanged': ['账号或配置已变更，请重新选择测试范围。', 'The account or settings changed. Review the test scope again.'],
            'cap.conflict': ['账号或模型目录已变更，测试已停止。请核对最新账号和积分倍率后重新测试。', 'Testing stopped because the account or catalog changed. Check the current account and credit multipliers before testing again.'],
            'cap.batchProgress': ['已测试 {completed}/{total}', 'Tested {completed}/{total}'],
            'cap.batchStopped': ['已停止', 'Stopped'],
            'cap.stop': ['停止测试', 'Stop tests'],
            'changes.title': ['目录变化：新增 {added} · 移除 {removed} · 调整 {changed}', 'Catalog changes: {added} added · {removed} removed · {changed} changed'],
            'changes.hint': ['保留仍适用的勾选和配置草稿。新增模型默认不启用。仅比较成功读取的目录，繁忙度不计入能力变化。', 'Valid selections and drafts are preserved. New models start disabled. Only successful catalogs are compared, excluding congestion.'],
            'changes.added': ['新增', 'Added'],
            'changes.removed': ['目录移除', 'Removed from catalog'],
            'changes.ratio': ['积分倍率', 'Credit multiplier'],
            'changes.supportsImages': ['图片输入', 'Image input'],
            'changes.strengths': ['思考档位', 'Thinking levels'],
            'changes.defaultStrength': ['默认思考档位', 'Default thinking level'],
            'changes.context': ['上下文', 'Context'],
            'changes.maxOutput': ['输出上限', 'Output limit'],
            'changes.name': ['名称', 'Name'],
            'changes.allowOff': ['可关闭思考', 'Allow thinking off'],
            'changes.yes': ['支持', 'Supported'],
            'changes.no': ['不支持', 'Not supported'],
            'time.justNow': ['刚刚', 'Just now'],
            'time.minutesAgo': ['{count} 分钟前', '{count} min ago'],
            'time.hoursAgo': ['{count} 小时前', '{count} hr ago'],
            'time.daysAgo': ['{count} 天前', '{count} days ago'],
            'health.details': ['查看异常详情', 'View error details'],
            'health.updateHint': ['更新「{name}」：填写同一个 AK 和新的 SK，将更新已有账号。', 'Update {name}: enter the same AK and the new SK to update the existing account.'],
            "health.available": ["可用", "Available"],
            "health.insufficient": ["余额不足", "Insufficient credits"],
            "health.credentials": ["凭证失效或权限不足", "Invalid credentials or permissions"],
            "health.model_disabled": ["模型服务未启用", "Model service disabled"],
            "health.rate_limited": ["被限流", "Rate limited"],
            "health.network": ["网络异常", "Network error"],
            "health.gateway": ["上游异常", "Gateway error"],
            "health.unknown": ["状态未确认", "Status unknown"],
            "health.checked": ["最近检查", "Last checked"],
            "health.update": ["更新凭证", "Update credentials"],
            "health.switch": ["可切换备用账号", "Switch to a backup account"],
            "models.imagesOnly": ["支持图片", "Image input"],
            "models.reasoningOnly": ["支持推理", "Reasoning"],
            'meta.title': ['码道连接器', 'CodeArts connector'],
            'meta.description': [
                '把华为云码道（CodeArts Agent）的模型接入 DSH：原生适配器直连网关，带多账号管理、模型目录与只读积分概览。',
                'Connects Huawei Cloud CodeArts models to DSH through a native adapter, with account management, a model catalog, and a read-only credit overview.',
            ],
            'pool.allSigned': ['今日全部已签', 'All checked in today'],
            'pool.showSecret': ['显示', 'Show'],
            'pool.hideSecret': ['隐藏', 'Hide'],
            'models.search': ['搜索模型名称或 ID', 'Search model name or ID'],
            'models.all': ['全部', 'All'],
            'models.enabledOnly': ['已启用', 'Enabled'],
            'models.imageOff': ['图片已关闭', 'Images off'],
            'models.imageDeclared': ['目录声明支持图片', 'Catalog lists image support'],
            'models.imageUnknown': ['目录未声明支持图片', 'Image support unlisted'],
            'models.imageOverride': ['图片已开启，目录未声明支持', 'Images on, support unlisted'],
            'models.chatCount': ['聊天可选 {count} 个', '{count} in the chat picker'],
            'models.providerCount': ['已启用 {enabled} / {total} 个模型', '{enabled} of {total} models enabled'],
            'models.providerUnavailable': ['暂时无法读取模型目录', 'Model catalog temporarily unavailable'],
            'models.afterSave': ['保存后可选 {count} 个', '{count} in chat after saving'],
            'models.noCompatible': ['请至少勾选一个上下文达到 128K 的模型', 'Select at least one model with 128K or more context'],
            'models.changedCount': ['有 {count} 个模型的修改未保存', 'Unsaved changes to {count} models'],
            'models.showMore': ['显示更多模型', 'Show more models'],
            'models.selectedCount': ['已勾选 {enabled} / {total} 个', '{enabled} of {total} selected'],
            'models.sort': ['模型排序', 'Sort models'],
            'models.sortDefault': ['默认顺序', 'Default order'],
            'models.sortRatio': ['倍率从低到高', 'Multiplier: low to high'],
            'models.sortName': ['名称排序', 'Name'],
            'models.noMatches': ['没有符合条件的模型', 'No matching models'],
            'models.clearFilters': ['清除筛选', 'Clear filters'],
            'models.about': ['目录说明与使用帮助', 'About the catalog'],
            'models.clean': ['模型配置已保存', 'Model settings saved'],
            'models.incomplete': ['当前目录不完整，已保留原配置和草稿。请重读模型目录后再保存。', 'The catalog is incomplete. Your settings and draft are preserved. Reload the catalog before saving.'],
            'models.needsAccount': ['请先连接码道账号，再为该账号保存模型配置。', 'Connect a CodeArts account to save its model settings.'],
            'models.saveHint': ['修改模型选择、能力开关、推理强度和上下文长度后，点击「保存模型配置」使修改生效。', 'Save model selection, capability switches, reasoning levels and context lengths with “Save model settings”.'],
            'models.contextLength': ['上下文长度', 'Context length'],
            'models.contextDefault': ['默认', 'Default'],
            'models.contextHint': ['为兼容宿主默认压缩预算，上下文至少为 128K；旧的小窗口配置将恢复模型默认值。', 'Context must be at least 128K for the Host’s default compaction budget; older smaller selections revert to the model default.'],
            'models.test': ['测试模型', 'Test model'],
            'models.testHint': ['每个模型发送一次简短文本请求，可能消耗积分或产生费用。', 'Each model receives one short text request. Tests may use credits or incur charges.'],
            'models.testSuccess': ['✓ 可用（{seconds}s）', '✓ Available ({seconds}s)'],
            'models.testFailed': ['✗ 测试失败（{seconds}s）', '✗ Test failed ({seconds}s)'],
            'models.testInvalid': ['未收到有效响应', 'No valid response'],
            'credit.lastResult': ['上次结果', 'Last result'],
            'credit.updated': ['积分更新时间', 'Credits updated'],
            'credit.refreshFailed': ['积分刷新失败，显示上次结果', 'Credits refresh failed; showing the last result'],
            'credit.unavailable': ['积分暂时无法读取，请重试', 'Credits are unavailable; please retry'],
            'credit.low': ['余额偏低', 'Low balance'],
            'credit.lowCount': ['{count} 个账号余额偏低', '{count} accounts with low balance'],
            'credit.expiringCount': ['{count} 个账号共 {amount} 积分即将到期', '{amount} credits expiring across {count} accounts'],
            'credit.alertOff': ['设置低余额提醒', 'Set a low balance alert'],
            'credit.alertOn': ['低于 {amount} 积分时提醒', 'Alert below {amount} credits'],
            'credit.alertLabel': ['提醒阈值（积分）', 'Alert threshold (credits)'],
            'credit.alertHint': ['仅在本机提醒。填 0 可关闭提醒，未更新的余额不计入汇总。', 'Local alert only. Use 0 to turn it off. Stale balances are excluded from totals.'],
            'credit.alertInvalid': ['请输入非负数，最多保留两位小数。', 'Enter a nonnegative number with up to two decimal places.'],
            'credit.alertSave': ['保存提醒', 'Save alert'],
            'credit.alertSaved': ['已保存提醒设置', 'Alert saved'],
            'credit.alertSession': ['无法保存到本机，本次设置只在当前窗口有效。', 'Local storage is unavailable. This setting applies only to this window.'],
            'credit.externalBalance': ['{source}剩余 {amount} 积分', '{source} · {amount} credits left'],
            'credit.alertPaused': ['暂时读不到最新余额，更新后将恢复提醒。', 'Alerts will resume when a current balance is available.'],
            'credit.alertDisabled': ['已关闭低余额提醒', 'Low balance alert disabled'],
            'credit.alertDraft': ['阈值有未保存的修改。', 'The threshold has unsaved changes.'],
            'chip.lastCredits': ['上次积分', 'Last credits'],
            'models.needOne': ['请至少启用一个模型后保存', 'Enable at least one model to save'],
            'diag.details': ['技术详情', 'Technical details'],
            'diag.copy': ['复制脱敏诊断信息', 'Copy redacted diagnostics'],
            'diag.copied': ['已复制脱敏诊断信息', 'Redacted diagnostics copied'],
            'diag.copyFailed': ['无法自动复制，请从下方手动复制。', 'Could not copy automatically. Copy the report below.'],
            'diag.configured': ['凭证已配置', 'Credentials configured'],
            'diag.notConfigured': ['尚未配置凭证', 'Credentials not configured'],
            'diag.credentialIssue': ['凭证需要检查', 'Check credentials'],
            'diag.catalogIssue': ['模型目录需要检查', 'Check catalog'],
            'diag.catalogSynced': ['模型目录已同步', 'Catalog synced'],
            'diag.catalogFallback': ['正在使用兜底目录', 'Using fallback catalog'],
            'diag.catalogCached': ['正在使用缓存目录', 'Using cached catalog'],
            'diag.modelCount': ['{count} 个模型', 'Models: {count}'],
            'diag.current': ['当前连接', 'Current connection'],
            'diag.ready': ['本机凭证和目录正常，未发送测试消息', 'Local credentials and catalog ready. No test message sent.'],
            'diag.local': ['本机已配置凭证和模型目录，未发送测试消息', 'Credentials and catalog configured locally. No test message sent.'],
            'diag.balance': ['当前账号剩余 {amount} 积分。', 'This account has {amount} credits remaining.'],
            'diag.balancePending': ['当前账号积分待查询。', 'Credits have not been checked for this account.'],
            'diag.credit': ['积分暂不可读，仍可尝试对话', 'Credits unavailable. You can still try chatting.'],
            'diag.account': ['管理账号', 'Manage accounts'],
            'diag.models': ['管理模型', 'Manage models'],
            'diag.sync': ['重新同步目录', 'Sync catalog'],
            'diag.reload': ['刷新状态', 'Refresh status'],
            'diag.recent': ['最近一次模型调用异常', 'Last model request error'],
            'diag.noErrors': ['本机暂无记录', 'No local errors recorded'],
            'diag.partial': ['已收到部分输出，插件未自动重发。请先核对回复和工具执行结果，再决定是否继续。', 'Partial output received. Dock did not replay the request. Review the response and any tool actions before continuing.'],
            'diag.before': ['尚未收到回复', 'No output received'],
            'diag.credentials': ['检查登录状态和服务权限，必要时重新授权。', 'Check your sign-in and service permissions. Reauthorize if needed.'],
            'diag.model_disabled': ['请重读模型目录并选择其他可用模型。', 'Reload the catalog and choose another available model.'],
            'diag.rate_limited': ['请求过于频繁，请稍后再试。', 'Too many requests. Try again later.'],
            'diag.chatRateLimit': ['服务限流。若对话仍在重试，可等待或在对话中停止。', 'Rate limited. If the chat is still retrying, wait or stop it there.'],
            'diag.insufficient': ['检查积分，或选择有足够额度的账号。', 'Check your credits or choose another account.'],
            'diag.network': ['请检查网络连接，恢复后再试。', 'Check your network and retry once connected.'],
            'diag.gatewayHelp': ['检查服务状态和模型配置，稍后再试。', 'Check the service and model settings, then try again.'],
            'diag.unknown': ['查看活动记录和技术详情，确认配置后重试。', 'Review activity and technical details before retrying.'],
            'diag.detailErrors': ['连接详情', 'Connection details'],
            'diag.stale': ['账号或网关已变更，这次状态已过期。请刷新状态后再试。', 'The account or gateway changed. Refresh the stale status before retrying.'],
            'diag.currentInsufficient': ['当前账号积分不足', 'Current account has insufficient credits'],
            'diag.environment': ['环境变量凭证优先，本机切换已暂停。请在启动环境中检查凭证。', 'Environment credentials take priority. Local switching is paused. Check credentials in the launch environment.'],
            'diag.desktop': ['请在本机码道客户端重新登录，然后刷新状态。', 'Sign in again in the CodeArts desktop client, then refresh status.'],
            'diag.creditRefresh': ['刷新积分', 'Refresh credits'],
            'diag.creditDone': ['已刷新积分', 'Credits refreshed'],
            'diag.reloaded': ['已刷新状态', 'Status refreshed'],
            'diag.incomplete': ['部分状态未能更新，请稍后重试。', 'Some readings could not be updated. Try again later.'],
            'diag.accountReadFailed': ['账号状态读取失败，请刷新状态。', 'Could not read account status. Refresh to retry.'],
            'diag.statusReadFailed': ['无法确认当前连接和目录状态，请刷新状态。', 'Unable to verify connection and catalog status. Refresh to retry.'],
            'diag.lastSnapshot': ['上次读取的状态', 'Last known status'],
            'diag.serviceHelp': ['服务暂时不可用，请稍后再试。', 'Service unavailable. Try again later.'],
            'diag.checkFailed': ['账号检查失败，请重试。', 'Could not check accounts. Try again.'],
            'diag.authPhase': ['获取凭证时', 'While resolving credentials'],
            'diag.checkinHelp': ['可单独重试下方标为「可重试」的账号。', 'Retry individual accounts marked as ready below.'],
            'diag.checkinStatus': ['当前签到状态', 'Current check-in status'],
            'diag.checkinClear': ['当前未发现需要重试的签到。', 'No check-ins currently need a retry.'],
            'diag.checkinSettings': ['请在账号页检查每天自动签到的开关状态。', 'Check the automatic daily check-in setting on the Accounts tab.'],
            'diag.repairHint': ['请使用原账号登录。登录其他账号会将其添加到账号列表。', 'Sign in with the original account. Signing in with another account adds it to your list.'],
            'diag.otherAccount': ['本次操作更新了其他账号。「{name}」仍需检查，请使用原账号重试。', 'A different account was saved. Check {name} and try again with the original account.'],
            'diag.savedRefreshFailed': ['账号已保存，暂时无法确认连接状态。请刷新状态。', 'Account saved. Refresh to verify the connection.'],
            'diag.selectedActivity': ['所选活动异常', 'Selected activity issue'],
            'diag.accountCheck': ['重新检查账号', 'Recheck accounts'],
            'diag.noAlternative': ['暂无已确认可用的其他账号。可重新检查余额或添加账号。', 'No other account is confirmed available. Recheck balances or add an account.'],
            'diag.reauthorize': ['重新授权', 'Reauthorize'],
            'diag.showLatest': ['显示最近异常', 'Show latest issue'],
            'diag.recovery': ['账号处理', 'Account recovery'],
            'activity.repeat': ['共 {count} 次', '{count} times'],
            'activity.review': ['查看诊断', 'View diagnostics'],
            'start.env': ['环境变量凭证', 'Environment credentials'],
            'start.desktop': ['本机码道客户端', 'CodeArts desktop client'],
            'start.checkin': ['北京时间 09:00 起 · 全部账号', 'All accounts from 09:00 Beijing time'],
            'start.title': ['连接华为云码道', 'Connect to Huawei Cloud CodeArts'],
            'start.signedIn': ['当前使用{source}', 'Using {source}'],
            'start.other': ['添加其他账号', 'Add another account'],
            'start.return': ['返回对话', 'Return to chat'],
            'start.choose': ['回到对话，从模型选择器的「码果驿站」分组选择模型。', 'Return to chat and choose a model under Maguo Dock.'],
            'start.syncing': ['正在同步模型目录…', 'Syncing model catalog…'],
            'start.count': ['目录共 {total} 个模型，{count} 个可在对话中选择', '{count} of {total} models are selectable in chat'],
            'start.unconfirmed': ['尚未读取到在线目录，请检查账号或重新同步。', 'Live catalog unavailable. Check your account or sync again.'],
            'start.disabled': ['模型服务已停用，请在插件配置中启用。', 'Model provider disabled. Enable it in plugin settings.'],
            'start.none': ['请启用至少一个上下文达到 128K 的模型。', 'Enable a model with at least 128K context.'],
            'transfer.title': ['导出 {count} 个账号？', 'Export {count} accounts?'],
            'transfer.warning': ['文件包含明文密钥或登录凭证，持有文件的人可能使用这些账号。请仅用于个人设备迁移，并妥善保管。', 'The file contains plaintext keys or sign-in credentials. Anyone with the file may use these accounts. Keep it private and use it only to migrate your own devices.'],
            'transfer.confirm': ['确认导出', 'Confirm export'],
            'nav.label': ['码果驿站', 'Maguo Dock'],
            'brand.title': ['码果驿站', 'Maguo Dock'],
            'brand.subtitle': ['华为云码道与果办 · 账号、积分与模型管理', 'Huawei Cloud CodeArts and OfficeAce · accounts, credits and models'],
            'channel.label': ['模型渠道', 'Model provider'],
            'channel.codearts': ['码道 CodeArts', 'CodeArts'],
            'channel.officeace': ['果办 OfficeAce', 'OfficeAce'],
            'office.finishEdit': ['请先在「账号」页保存或取消网关编辑。', 'Save or cancel your gateway changes on the Accounts tab first.'],
            'office.noAccount': ['请先在「账号」页登录果办或添加连接。', 'Sign in to OfficeAce or add a connection on the Accounts tab.'],
            'office.noSelection': ['当前没有可供对话选择的模型。请检查模型目录和勾选状态。', 'No models are available in chat. Check the catalog and your selections.'],
            'office.checkConnection': ['最近一次请求失败，请检查账号权限、积分和模型目录。', 'The last request failed. Check access, credits and the model catalog.'],
            'diag.connectionType': ['连接方式', 'Connection type'],
            'diag.officeGateway': ['果办分配的网关', 'OfficeAce-assigned gateway'],
            'office.host': ['Harness 果办提供方', 'OfficeAce provider in Harness'],
            'office.custom': ['自备网关', 'Custom gateway'],
            'office.start': ['连接华为云果办', 'Connect to Huawei Cloud OfficeAce'],
            'office.choose': ['回到对话，从模型选择器的「果办 OfficeAce」分组选择模型。', 'Return to chat and choose a model under OfficeAce.'],
            'office.hostScope': ['原提供方管理的全部账号', 'All accounts at the original provider'],
            'office.gatewayScope': ['计费与额度由网关管理', 'The gateway manages billing and quotas'],
            'office.catalogAvailable': ['已加载目录', 'Catalog loaded'],
            'office.hostMissing': ['提供方不可用', 'Provider unavailable'],
            'office.link': ['连接 Harness 已授权的果办', 'Connect OfficeAce from Harness'],
            'office.linked': ['已连接 Harness 中的果办', 'Connected to OfficeAce in Harness'],
            'office.managed': ['授权、积分、签到和账号切换由原提供方管理。', 'The original provider manages authorization, credits, check-ins and account switching.'],
            'office.providerTools': ['Harness 果办积分', 'OfficeAce credits in Harness'],
            'office.native': ['华为云账号 · 浏览器授权', 'Huawei Cloud account · Browser authorization'],
            'office.authorized': ['果办授权成功，模型目录已更新。', 'OfficeAce authorized. Model catalog updated.'],
            'office.authRefreshFailed': ['果办授权成功，账号列表刷新失败。请点击「刷新」。', 'OfficeAce authorized. Click Refresh to reload the account list.'],
            'office.noSubscription': ['该账号尚未获得果办模型权限。请在果办中确认开通和授权，再返回驿站登录。', 'This account has no OfficeAce model access yet. Enable and authorize it in OfficeAce, then sign in again here.'],
            'office.differentAccount': ['登录账号与原果办账号不一致。要添加新账号，请点击「添加账号」再打开浏览器授权。', 'This is a different OfficeAce account. To add it, select “Add an account” and then “Authorize in browser”.'],
            'office.unsupportedGateway': ['驿站暂不支持该账号的果办模型网关，未保存本次授权。', 'Dock does not yet support the OfficeAce gateway for this account. This authorization was not saved.'],
            'office.removeNative': ['移除果办账号「{name}」并删除本机保存的果办授权信息？', 'Remove OfficeAce account “{name}” and delete its locally saved authorization data?'],
            'office.sameAccount': [
                '可用码道的华为云账号单独授权果办。返回后会自动验证并加载可用模型，验证会发送真实请求，可能消耗积分或产生费用。',
                'Authorize OfficeAce separately with your Huawei Cloud account. It then verifies and loads available models using real requests, which may use credits or incur charges.',
            ],
            'office.providerHint': ['以下操作由 Harness 中的果办提供方执行，仅适用于该提供方管理的账号。', 'These actions apply only to accounts managed by the OfficeAce provider in Harness.'],
            'office.currentRewards': ['仅操作当前果办账号', 'Applies to the current OfficeAce account only'],
            'office.claim': ['手动签到', 'Check in'],
            'office.claimCurrent': ['为当前果办账号「{name}」领取今日奖励？', 'Claim today’s reward for the current OfficeAce account “{name}”?'],
            'office.checkedIn': ['已签到', 'Checked in'],
            'office.notCheckedIn': ['未签到', 'Not checked in'],
            'office.claimed': ['签到成功，已领取 {amount} 积分。', 'Checked in and claimed {amount} credits.'],
            'office.already': ['暂无可领取的奖励。', 'No reward available.'],
            'office.creditsFailed': ['未能获取果办积分结果，请检查当前账号的授权和活动状态。', 'Could not verify OfficeAce credits. Check account authorization and reward availability.'],
            'office.claimConfirm': [
                '为 Harness 果办提供方的全部账号（包括已停用账号）领取今日奖励？',
                'Claim today’s rewards for all accounts managed by the OfficeAce provider in Harness, including disabled accounts?',
            ],
            'office.providerEmpty': ['果办提供方暂无账号，请先完成浏览器授权。', 'No OfficeAce accounts yet. Authorize in your browser first.'],
            'office.creditTotals': ['已查询 {count} 个账号，合计 {amount} 积分，失败 {failed} 个。', 'Checked {count} accounts with {amount} credits in total. {failed} checks failed.'],
            'office.creditMissing': ['积分查询失败，共 {failed} 个账号，余额未知。', 'Could not read credits for {failed} accounts. Balance unknown.'],
            'office.claimTotals': ['{count} 个账号共领取 {amount} 积分，{already} 个已领或暂无奖励，{failed} 个失败。', 'Claimed {amount} credits for {count} accounts. {already} already claimed or ineligible, {failed} failed.'],
            'office.providerError': ['果办提供方未返回有效结果，请在原提供方中检查授权和操作记录。', 'No valid result from the OfficeAce provider. Check authorization and activity in its settings.'],
            'office.unavailable': [
                '原 Harness 果办提供方不可用。你也可以在上方直接登录果办。',
                'The linked OfficeAce provider in Harness is unavailable. You can sign in to OfficeAce directly above.',
            ],
            'office.gateway': ['添加兼容网关', 'Add compatible gateway'],
            'office.unlink': ['断开连接', 'Disconnect'],
            'office.unlinkConfirm': ['断开与 Harness 果办提供方的连接？原提供方的账号和授权会保留。', 'Disconnect OfficeAce in Harness? Accounts and authorization stay with the original provider.'],
            'office.unlinked': ['已断开连接，原提供方的账号和授权仍保留。', 'Disconnected. The original accounts and authorization are unchanged.'],
            'office.connect': ['网关使用说明', 'Gateway requirements'],
            'office.requirements': [
                '使用已获授权的 OpenAI 兼容网关。模型权限和计费由网关决定，果办客户端积分未必适用。',
                'Use an authorized OpenAI-compatible gateway. The gateway determines model access and billing. OfficeAce app credits may not apply.',
            ],
            'office.baseUrl': ['API 根地址', 'API base URL'],
            'office.key': ['API Key', 'API key'],
            'office.safety': [
                '请只填写可信的 HTTPS 地址，本机回环地址可用 HTTP。API Key 将以明文保存在宿主本机。请勿填写华为云账号密码。',
                'Use only trusted HTTPS addresses. Local loopback addresses also support HTTP. The key is stored in plain text on the host computer. Never enter your Huawei Cloud password.',
            ],
            'office.save': ['验证并保存', 'Verify and save'],
            'office.verifying': ['正在验证模型目录…', 'Verifying the model catalog…'],
            'office.edit': ['编辑账号', 'Edit account'],
            'office.newKey': ['请重新输入 API Key', 'Re-enter the API key'],
            'office.remove': ['移除果办账号「{name}」及本机保存的 API Key？', 'Remove OfficeAce account “{name}” and its saved API key?'],
            'office.removed': ['已移除果办账号', 'OfficeAce account removed'],
            'office.auto': [
                '仅适用于兼容网关账号。输出前遇到账号限流或余额不足时，可换用同一网关下启用了相同模型的账号重试。',
                'Applies to compatible gateway accounts only. Before a response starts, an account rate limit or insufficient balance can trigger a retry on another account with the same gateway and model enabled.',
            ],
            'office.catalog': ['{count} 个模型', '{count} models'],
            'office.tested': ['✓ 连接成功，已读取 {total} 个模型，其中 {count} 个兼容。', '✓ Connected. Read {total} models, including {count} compatible models.'],
            'office.changed': ['果办账号或目录已变更，已重新读取当前配置。请核对后再操作。', 'The OfficeAce account or catalog changed. Review the reloaded settings before trying again.'],
            'office.savedName': ['当前保存的名称为「{name}」。', 'The saved name is now “{name}”.'],
            'office.reloadFailed': ['果办账号或目录已变更，暂时无法读取当前配置。请在诊断页刷新状态。', 'The OfficeAce account or catalog changed and could not be reloaded. Refresh the status in Diagnostics.'],
            'office.hostSettings': ['勾选模型后，点击「保存模型配置」。模型参数由原 Harness 提供方管理。', 'Select models and save your changes. The linked Harness provider manages model parameters.'],
            'office.conflict': ['果办账号或目录已变更，测试已停止。请核对当前账号和模型后重新测试。', 'Testing stopped because the OfficeAce account or catalog changed. Review the account and model before testing again.'],
            'office.error': ['最近一次异常', 'Last error'],
            'office.failed': ['操作失败，请检查地址、密钥和网关权限后重试。', 'Operation failed. Check the URL, key and gateway permissions, then retry.'],
            'office.loading': ['正在处理…', 'Working…'],
            'brand.encourage': ['点个 Star', 'Star this project'],
            'brand.update': ['有新版本', 'Update available'],
            'tab.account': ['账号', 'Accounts'],
            'tab.models': ['模型', 'Models'],
            'tab.diagnostics': ['诊断', 'Diagnostics'],
            'tab.activity': ['活动记录', 'Activity'],
            'activity.title': ['活动记录', 'Activity'],
            'activity.hint': ['本机保留最近 {limit} 条', 'Last {limit} events kept locally'],
            'activity.refresh': ['刷新记录', 'Refresh activity'],
            'activity.clear': ['清空记录', 'Clear activity'],
            'activity.clearConfirm': ['清空本机{channel}的全部 {count} 条活动记录？此操作无法撤销。', 'Clear all {count} local {channel} events? This cannot be undone.'],
            'activity.cleared': ['活动记录已清空', 'Activity cleared'],
            'activity.failed': ['活动记录操作失败，请重试', 'Could not update activity. Try again.'],
            'activity.category': ['活动类型', 'Activity type'],
            'activity.status': ['活动结果', 'Result'],
            'activity.all': ['全部', 'All'],
            'activity.issues': ['全部异常', 'All issues'],
            'activity.reset': ['重置筛选', 'Reset filters'],
            'activity.partial': ['已收到部分输出', 'Partial output received'],
            'activity.account': ['账号', 'Accounts'],
            'activity.models': ['模型', 'Models'],
            'activity.checkin': ['签到', 'Check-in'],
            'activity.system': ['系统', 'System'],
            'activity.success': ['成功', 'Succeeded'],
            'activity.warning': ['部分异常', 'With issues'],
            'activity.error': ['失败', 'Failed'],
            'activity.empty': ['暂无活动记录，后续操作会显示在这里。', 'No activity yet. Future operations will appear here.'],
            'activity.noMatch': ['没有符合筛选条件的记录', 'No matching activity'],
            'activity.count': ['显示 {shown} / {total} 条', '{shown} of {total}'],
            'activity.total': ['共 {total} 条', '{total} total'],
            'activity.unknown': ['插件活动', 'Plugin activity'],
            'activity.action.account.add': ['添加账号', 'Account added'],
            'activity.action.account.update': ['更新账号凭证', 'Account credentials updated'],
            'activity.action.account.import': ['导入账号', 'Accounts imported'],
            'activity.action.account.remove': ['移除账号', 'Account removed'],
            'activity.action.account.activate': ['切换账号', 'Account switched'],
            'activity.action.account.rename': ['修改账号名', 'Account renamed'],
            'activity.action.account.export': ['导出账号', 'Accounts exported'],
            'activity.action.account.check': ['检查账号状态', 'Account health checked'],
            'activity.action.credentials.save': ['保存账号凭证', 'Credentials saved'],
            'activity.action.credentials.clear': ['清除账号凭证', 'Credentials cleared'],
            'activity.action.models.save': ['保存模型配置', 'Model settings saved'],
            'activity.action.models.test': ['测试模型', 'Model tested'],
            'activity.action.models.request': ['模型调用异常', 'Model request failed'],
            'activity.action.settings.save': ['保存偏好设置', 'Preferences saved'],
            'activity.action.checkin.enable': ['开启每天自动签到', 'Automatic check-in enabled'],
            'activity.action.checkin.disable': ['关闭每天自动签到', 'Automatic check-in disabled'],
            'activity.action.checkin.manual': ['手动签到', 'Manual check-in'],
            'activity.action.checkin.auto': ['每天自动签到', 'Automatic check-in'],
            'activity.action.catalog.update': ['模型目录已更新', 'Model catalog updated'],
            'activity.action.catalog.refresh': ['刷新模型目录', 'Model catalog refresh'],
            'activity.action.connection.test': ['测试连接', 'Connection test'],
            'activity.detail.added': ['新增 {count}', '{count} added'],
            'activity.detail.updated': ['更新 {count}', '{count} updated'],
            'activity.detail.skipped': ['跳过 {count}', '{count} skipped'],
            'activity.detail.total': ['共 {count} 个', '{count} total'],
            'activity.detail.enabled': ['启用 {count} 个模型', '{count} enabled'],
            'activity.detail.claimed': ['{count} 个账号领取成功', '{count} claimed'],
            'activity.detail.partial': ['{count} 个账号部分完成', '{count} partially completed'],
            'activity.detail.failed': ['{count} 项失败', '{count} failed'],
            'activity.detail.available': ['{count} 个可用', '{count} available'],
            'activity.detail.unavailable': ['{count} 个异常', '{count} unavailable'],
            'activity.detail.attempted': ['检查 {count} 个账号', '{count} checked'],
            'account.title': ['华为云凭证', 'Huawei Cloud credentials'],
            'account.hint': [
                '填一次永久 AK/SK 即可长期使用：插件会自动换 STS 临时令牌并在到期前续期，不需要你手动维护。不填也行——装过并登录过码道客户端的话，插件会借用它的登录态。',
                'One permanent AK/SK pair is enough: the plugin exchanges it for STS and renews before expiry. Leaving it empty also works when the CodeArts client is installed and signed in on this machine.',
            ],
            'account.ak': ['Access Key ID', 'Access Key ID'],
            'account.sk': ['Secret Access Key', 'Secret Access Key'],
            'account.placeholdersuffix': ['（要改就整对重填）', ' (re-enter the whole pair to change)'],
            'account.placeholderAk': ['粘贴 Access Key ID', 'Paste the Access Key ID'],
            'account.placeholderSk': ['粘贴 Secret Access Key', 'Paste the Secret Access Key'],
            'account.save': ['保存', 'Save'],
            'account.saving': ['保存中…', 'Saving…'],
            'account.saved': ['已保存并立即生效', 'Saved and in effect'],
            'account.saveFail': ['保存失败', 'Save failed'],
            'account.test': ['测试连接', 'Test connection'],
            'account.testing': ['测试中…', 'Testing…'],
            'account.refreshing': ['刷新中…', 'Refreshing…'],
            'account.refresh': ['刷新目录与积分', 'Refresh catalog and credit'],
            'account.needBoth': ['Access Key ID 和 Secret Access Key 都要填。', 'Both fields are required.'],
            'account.keySafety': [
                '请仅填写本人有权使用的访问密钥。密钥将以明文保存在宿主本机。',
                'Use only access keys you are authorized to use. Keys are saved in plain text on this host.',
            ],
            'account.whereToGet': ['怎么拿到 AK/SK', 'Where to get an AK/SK'],
            'account.whereToGetBody': [
                '华为云控制台 → 右上角账号名 → 我的凭证 → 访问密钥 → 新增访问密钥。下载的 credentials.csv 里 Access Key Id 和 Secret Access Key 对应上面两栏（Secret 只在创建时显示一次）。不需要填 STS。',
                'Huawei Cloud console → account menu → My credentials → Access keys → Add access key. The downloaded credentials.csv holds the Access Key Id and Secret Access Key (the secret is shown once). No STS value is needed.',
            ],
            'account.sourceTitle': ['当前生效的凭证来源', 'Credential source in effect'],
            'account.sourceNone': ['尚未解析到可用凭证', 'No usable credential resolved yet'],
            'account.temporary': [
                '正在使用从码道登录态借来的临时凭证，几小时后会失效。失效后打开一次码道客户端让它刷新即可恢复；填上永久 AK/SK 可以免去这一步。',
                'Running on a temporary credential borrowed from the CodeArts client. It expires in a few hours; opening the client refreshes it. A permanent AK/SK removes this step.',
            ],
            'account.identity': ['账号', 'Account'],
            'account.credit': ['积分', 'Credits'],
            'account.creditBalance': ['剩余 {remain} / 共 {total}', '{remain} of {total} remaining'],
            'account.creditUnread': ['读不到积分（不影响对话）', 'Credits unreadable (chatting still works)'],
            'account.roles': ['企业角色', 'Enterprise roles'],
            'models.title': ['模型目录', 'Model catalog'],
            'models.pickerHint': [
                '保存后，在对话的模型选择器中打开「{group}」分组，选择已启用的模型。',
                'After saving, choose an enabled model under {group} in the chat model picker.',
            ],
            'models.pickerFallback': ['网关暂时不可用时会显示兜底清单。若找不到模型，请重新读取目录。', 'The fallback list appears when the gateway is unavailable. Reload the catalog if models are missing.'],
            'models.hint': [
                '重读目录会从当前连接获取最新模型和能力。仅显示上游提供的积分倍率。',
                'Reloading fetches the latest models and capabilities from the current connection. Credit multipliers appear only when provided by the service.',
            ],
            'models.refresh': ['重读模型目录', 'Reload catalog'],
            'office.modelsLoading': ['正在读取并验证模型…', 'Loading and verifying models…'],
            'office.modelsHint': [
                '登录或重读目录时会自动发送简短真实请求，仅加载验证可用的模型，可能消耗积分或产生费用。',
                'Sign-in and catalog reload send short real requests and load only verified models. Verification may use credits or incur charges.',
            ],
            'models.source': ['来源', 'Source'],
            'models.sourceGateway': ['上游网关', 'Upstream gateway'],
            'models.sourceCache': ['本地缓存', 'Local cache'],
            'models.sourceFallback': ['兜底清单（未连上网关）', 'Fallback list (gateway unreachable)'],
            'models.refreshedAt': ['上次刷新', 'Last refreshed'],
            'models.refreshed': ['已从上游重读模型目录', 'Catalog re-read from upstream'],
            'models.saved': ['已保存，模型选择器已更新', 'Saved; the model picker has been updated'],
            'models.savedReloadFailed': ['已保存，暂时无法重读模型目录。', 'Saved, but the catalog could not be reloaded.'],
            'models.save': ['保存模型配置', 'Save model settings'],
            'models.discard': ['放弃修改', 'Discard'],
            'models.draftConflict': ['已保留草稿。其他窗口的选择或模型目录已更新，请核对最新配置后再保存。', 'Draft kept. Review the latest selection or catalog changes before saving.'],
            'models.checkDraft': ['在最新配置上核对修改', 'Review edits on latest settings'],
            'models.hiddenDraft': ['有 {count} 个模型已隐藏或下架。要放弃它们的未保存修改，继续核对其余草稿吗？取消可保留全部草稿。', 'Edits to {count} hidden or removed models cannot be applied. Discard those edits and review the rest? Cancel to keep all drafts.'],
            'models.reviewed': ['已将你的修改叠加到最新配置，请核对标有“未保存”的模型后再保存。', 'Your edits are shown on the latest settings. Check the unsaved models before saving.'],
            'models.discardWithdrawn': ['保留已下架的模型会超过 {limit} 条配置上限。要清除当前账号在此网关已下架的 {count} 个模型的选择和参数，并保存本次修改吗？取消会保留原配置和草稿。', 'Keeping unavailable models would exceed the limit of {limit} entries. Clear selections and overrides for all {count} unavailable models on this account and gateway, and save your edits? Cancel to keep the existing settings and draft.'],
            'models.versionMissing': ['此服务未提供模型选择版本，请更新插件并重新打开设置。', 'Update the plugin and reopen settings to use versioned model saves.'],
            'models.baseline': ['已按当前清单记录选择，今后新增的模型需要手动启用。', 'Selection recorded from this catalog. Enable future additions manually.'],
            'models.baselinePending': ['选择暂未写入，已保留当前勾选。请检查设置是否可写并重读目录。', 'Selection pending. Check write access and reload the catalog.'],
            'models.saveFailed': ['保存失败', 'Save failed'],
            'models.dirty': ['未保存', 'unsaved'],
            'models.images': ['图片', 'Image'],
            'models.allowOff': ['可关闭思考', 'Can disable'],
            'models.effort': ['默认推理强度', 'Default reasoning'],
            'models.empty': [
                '当前目录暂无可用模型，请重读模型目录。',
                'No models are available in this catalog. Reload the catalog to check again.',
            ],
            'models.refreshFailed': ['刷新失败', 'Refresh failed'],
            'models.count': ['个数', 'Count'],
            'models.colContext': ['上下文', 'Context'],
            'models.colOutput': ['输出上限', 'Output cap'],
            'diag.title': ['诊断', 'Diagnostics'],
            'diag.version': ['插件版本', 'Plugin version'],
            'diag.provider': ['Provider 路由', 'Provider route'],
            'diag.gateway': ['网关', 'Gateway'],
            'diag.credentialPath': ['凭证文件', 'Credential file'],
            'diag.catalogError': ['目录错误', 'Catalog error'],
            'diag.credentialError': ['凭证错误', 'Credential error'],
            'diag.reportTitle': ['脱敏诊断 JSON', 'Redacted diagnostics JSON'],
            'diag.reportHint': [
                '仅包含插件版本、状态、来源类型和数量等诊断字段。',
                'Includes diagnostic fields such as plugin version, status, source type, and counts.',
            ],
            'diag.none': ['（无）', '(none)'],
            'diag.configSchema': ['Config schema（模型页显示卡片的前提）', 'Config schema (required for the model card)'],
            'diag.schemaMissing': ['缺失（模型页不会显示本插件的卡片）', 'missing (the model page will not show this provider)'],
            'diag.gatewayDefault': ['默认（cn-north-4）', 'Default (cn-north-4)'],
            'common.loading': ['加载中…', 'Loading…'],
            'common.retry': ['重试', 'Retry'],
            'common.retryHint': [
                '暂时无法完成请求，请重试。',
                'The request could not be completed. Please retry.',
            ],
            'pool.title': ['账号池', 'Accounts'],
            'pool.expiring': ['{amount} 积分即将到期', '{amount} credits expiring'],
            'pool.expiringHint': [
                '上游会报告有多少积分将要过期，但不下发具体到期时间，所以这里只显示金额。',
                'The upstream reports how many credits are expiring but never when, so only the amount is shown.',
            ],
            'pool.colAccount': ['账号', 'Account'],
            'pool.colCredits': ['积分', 'Credits'],
            'pool.colCheckin': ['签到', 'Check-in'],
            'pool.current': ['首选', 'Preferred'],
            'pool.checkAll': ['检查全部账号', 'Check all accounts'],
            'pool.checkAllLoading': ['检查中…', 'Checking…'],
            'pool.checkAllResult': ['检查完成：{total} 个账号，{available} 个可用，{unavailable} 个异常', 'Checked {total} accounts: {available} available, {unavailable} with issues'],
            'pool.switching': ['正在切换…', 'Switching…'],
            'pool.switched': ['已切换到「{account}」', 'Switched to {account}'],
            'pool.switchFailed': ['切换到「{account}」失败：{error}', 'Could not switch to {account}: {error}'],
            'pool.activate': ['切换', 'Switch'],
            'pool.editName': ['修改名称', 'Edit name'],
            'pool.namePlaceholder': ['账号名称', 'Account name'],
            'pool.saveName': ['保存', 'Save'],
            'pool.savingName': ['保存中…', 'Saving…'],
            'pool.cancelName': ['取消', 'Cancel'],
            'pool.nameSaved': ['账号名称已更新', 'Account name updated'],
            'pool.nameSaveFailed': ['修改账号名称失败', 'Could not update account name'],
            'pool.remove': ['移除', 'Remove'],
            'pool.removeConfirm': [
                '移除这个账号？它保存的 AK/SK 会从本机删除。',
                'Remove this account? Its saved AK/SK is deleted from this machine.',
            ],
            'pool.empty': [
                '还没有账号。在下面填一对 AK/SK，或者从华为云导出的 credentials.csv 导入。',
                'No accounts yet. Add an AK/SK pair below, or import the credentials.csv exported from the Huawei Cloud console.',
            ],
            'pool.addTitle': ['添加账号', 'Add an account'],
            'pool.add': ['添加', 'Add'],
            'pool.importTitle': ['导入', 'Import'],
            'pool.importPlaceholder': ['AK,SK（每行一对）', 'AK,SK (one pair per line)'],
            'pool.import': ['导入', 'Import'],
            'pool.importResult': [
                '导入完成：新增 {added}，更新 {updated}，跳过 {skipped}',
                'Imported: {added} added, {updated} updated, {skipped} skipped',
            ],
            'pool.importEmpty': ['没有认出任何 AK/SK 对。', 'No AK/SK pair recognised.'],
            'pool.export': ['导出', 'Export'],
            'pool.exporting': ['导出中…', 'Exporting…'],
            'pool.exportHint': [
                '导出的内容含明文密钥，只贴到你自己信任的地方。',
                'The export contains plain-text keys — only paste it somewhere you trust.',
            ],
            'pool.exported': ['已导出文件 {name}', 'Saved {name}'],
            'pool.importHint': [
                '选一个华为云 credentials.csv、每行 AK,SK 的文本、或本插件导出的 JSON。选完会先显示预览，确认后再写入。',
                'Pick a Huawei Cloud credentials.csv, a text file with one AK,SK per line, or JSON exported by this plugin. You see a preview before anything is written.',
            ],
            'pool.checkinPending': ['待签', 'Due'],
            'pool.added': ['已添加账号', 'Account added'],
            'pool.updated': ['已更新该账号的密钥', 'That account was updated'],
            'pool.importing': ['导入中…', 'Importing…'],
            'pool.previewTotal': ['将导入以下 {count} 个账号，确认后写入。', 'Confirm to import the following {count} accounts.'],
            'pool.previewMatch': ['与已有账号或本批其他条目匹配，可能更新凭证', 'Matches an existing account or another entry in this file. Credentials may be updated.'],
            'pool.previewSkipped': ['另有 {count} 条记录未识别，将跳过。', '{count} unrecognized entries will be skipped.'],
            'pool.previewPending': ['授权已过期，待验证', 'Authorization expired, verification pending'],
            'pool.previewRenewal': ['确认后将尝试续期并验证身份。全部账号验证通过后才会导入。', 'After confirmation, Dock will try to renew expired authorizations and verify identity. Import requires all accounts to pass verification.'],
            'pool.importConfirm': ['导入 {count} 个', 'Import {count}'],
            'pool.cancel': ['取消', 'Cancel'],
            'pool.exportFailed': ['导出失败', 'Export failed'],
            'pool.importShow': ['批量导入', 'Bulk import'],
            'pool.importHide': ['收起批量导入', 'Hide bulk import'],
            'pool.checkinClaim': ['签到', 'Check in'],
            'pool.checkinDone': ['今日已签', 'Checked in'],
            'pool.checkinUnavailable': ['不可领取', 'Unavailable'],
            'pool.checkinNone': ['无活动', 'No campaign'],
            'pool.checkinFailedRead': ['读取失败', 'Read failed'],
            'pool.checkinUnknown': ['未读取', 'Not read'],
            'pool.checkinDetails': ['查看{name}的签到状态', 'View check-in status for {name}'],
            'pool.checkin.in_progress': ['签到处理中', 'Claim in progress'],
            'pool.checkin.cooling': ['等待重试', 'Waiting to retry'],
            'pool.checkin.ready': ['可重试', 'Ready to retry'],
            'pool.checkin.exhausted': ['已达今日上限', 'Daily retry limit reached'],
            'pool.checkin.skipped': ['已停止重试', 'Retry stopped'],
            'pool.checkinAttempts': ['已尝试 {count}/{max} 次', '{count}/{max} attempts'],
            'pool.checkinRetryAt': ['下次可重试：{time}', 'Next retry: {time}'],
            'pool.checkinWaitUntil': ['最早可于 {time} 重试', 'Earliest retry at {time}'],
            'pool.checkinAllExhausted': ['已达今日上限，请明天再试', 'Daily retry limit reached. Try again tomorrow.'],
            'pool.checkinInspect': ['签到状态未确认，请先检查全部账号。', 'Check all accounts to refresh the check-in status.'],
            'pool.checkinInProgressHint': ['签到请求仍在处理中，请稍候再刷新。', 'A check-in request is still in progress. Refresh again shortly.'],
            'pool.checkinInspectFailures': ['展开账号的签到状态可查看原因', 'Expand the account’s check-in status for details'],
            'pool.checkinAll': ['一键签到', 'Check in now'],
            'pool.checkinAllHint': ['立刻为所有可签到账号领取一次', 'Claim once for each eligible account'],
            'pool.dailyCheckin': ['每天自动签到', 'Automatic daily check-in'],
            'pool.dailyCheckinHint': [
                '插件运行期间，每天北京时间 09:00 起为所有账号领取每日签到；9 点后启动会补签，其他福利需手动一键领取。',
                'Claims daily check-ins for all accounts from 09:00 Beijing time (UTC+8), catching up on later starts while the plugin is running. Claim other rewards manually.',
            ],
            'pool.dailyCheckinSaving': ['正在保存…', 'Saving…'],
            'pool.dailyCheckinFailed': ['保存自动签到设置失败', 'Could not save automatic check-in'],
            'pool.checkinClaiming': ['签到中…', 'Claiming…'],
            'pool.checkinNoneToday': ['当前没有可领取的福利', 'No rewards available right now'],
            'pool.checkinResult': ['本轮签到 · 全部完成 {claimed} · 部分完成 {partial} · 失败 {failed} · 跳过 {skipped}', 'Accounts · {claimed} completed · {partial} partial · {failed} failed · {skipped} skipped'],
            'pool.checkinAmount': ['本轮领取 {amount} 积分', 'Claimed {amount} credits'],
            'pool.checkinDue': ['可领 {amount} 积分', '{amount} credits available'],
            'pool.checkinAutoRetry': ['北京时间 09:00 起自动重试', 'Automatic retry from 09:00 Beijing time'],
            'pool.checkinManualRetry': ['需手动重试', 'Manual retry required'],
            'pool.checkinRetry': ['重试此账号', 'Retry this account'],
            'pool.checkinRetryLabel': ['重试领取「{name}」的可领福利', 'Retry eligible rewards for {name}'],
            'pool.checkinSinglePartial': ['部分完成', 'Partially completed'],
            'pool.checkinSingleDone': ['已领取', 'Claimed'],
            'pool.checkinFailed': ['签到失败', 'Check-in failed'],
            'pool.checkinPerCampaign': ['已签 {done}/{total}', '{done}/{total} claimed'],
            'pool.checkinAuto': ['系统自动发放', 'granted automatically'],
            'pool.checkinAlreadyClaimed': ['已领取', 'already claimed'],
            'pool.checkinNeedsCondition': ['需先满足条件', 'needs a prerequisite'],
            'chip.loading': ['读取中…', 'Reading…'],
            'chip.credits': ['积分', 'credits'],
            'chip.panelTitle': ['码果驿站账号与积分', 'Maguo Dock accounts and credits'],
            'chip.refreshHint': ['重新读取所有账号的积分', 'Re-read every account\'s credits'],
            'chip.settings': ['设置', 'Settings'],
            'chip.switchTo': ['切换到 {account}', 'Switch to {account}'],
            'chip.refresh': ['刷新', 'Refresh'],
            'chip.dataSource': ['额度数据来自华为云码道', 'Credit data from Huawei Cloud CodeArts'],
            'chip.officeTitle': ['果办账号与积分', 'OfficeAce accounts and credits'],
            'chip.officeRefresh': ['刷新果办账号列表和当前内置账号的积分', 'Refresh OfficeAce accounts and the current built-in account’s credits'],
            'chip.officeSource': ['积分来自华为云果办', 'Credits from Huawei Cloud OfficeAce'],
            'chip.afterSwitch': ['切换后查看', 'Switch to view'],
            'chip.hostCredits': ['原提供方管理', 'Provider managed'],
            'chip.gatewayCredits': ['网关管理', 'Gateway managed'],
            'chip.unavailable': ['积分暂不可用', 'Credits unavailable'],
            'chip.updatedAt': ['更新于 {time}', 'Updated {time}'],
            'chip.noCredential': ['未配置凭证', 'No credentials'],
            'chip.noCredentialHint': [
                '还没有可用的码道凭证。到「设置 → 码果驿站」添加账号。',
                'No usable Maguo Dock credentials yet. Add an account in Settings → Maguo Dock.',
            ],
            'migration.switch': ['切换至码果驿站', 'Switch to Maguo Dock'],
            'migration.hint': ['保留当前模型与推理强度，切换到码果驿站。两个插件的账号、凭据、签到和调度分别管理；同一账号日常推荐主用一个插件。', 'Keep the current model and reasoning effort and switch to Maguo Dock. Each plugin manages its own accounts, credentials, check-ins and schedules. For daily use with one account, use one plugin as your primary.'],
            'migration.unavailable': ['此模型在码果驿站中不可用，请从模型选择器重新选择。', 'This model is unavailable in Maguo Dock. Choose a model from the picker.'],
            'migration.failed': ['切换失败，请重试或从模型选择器选择码果驿站模型。', 'Could not switch. Try again or choose a Maguo Dock model from the picker.'],
        };
        /**
         * Resolve a string for the active locale.
         *
         * Read from `document.documentElement.lang` rather than the Host's locale
         * service: this module renders inside the same document, and reading the
         * attribute avoids depending on a service whose signature may change.
         */
        /** Whether the surrounding document is in Chinese. */
        function isChinese() {
            const lang = ((typeof document !== 'undefined' && document.documentElement.lang) ||
                (typeof navigator !== 'undefined' && navigator.language) ||
                'en').toLowerCase();
            return lang.startsWith('zh');
        }
        function t(key) {
            const entry = STRINGS[key];
            if (!entry)
                return key;
            return isChinese() ? entry[0] : entry[1];
        }
        /** Read a plugin route, allowing its Host half time to mount. */
        async function getRoute(path, options = {}) {
            return requestRoute(path, { ...options, headers: { accept: 'application/json' } });
        }
        const accountFileLimit = 8 * 1024 * 1024;
        async function readModels(view, signal, background) {
            if (!view.expanded) {
                const summary = await getRoute('/models?view=summary', { signal });
                if (summary?.models !== undefined ? !Array.isArray(summary.models) : !validCounts(summary?.counts)) {
                    throw new Error(t('request.invalidResponse'));
                }
                return summary;
            }
            const tag = background && view.tag;
            const headers = { accept: 'application/json', ...(tag && { 'If-None-Match': tag }) };
            const result = await requestRoute('/models', { signal, headers }, ROUTE, view);
            if (!Array.isArray(result?.models))
                throw new Error(t('request.invalidResponse'));
            return result;
        }
        /** Bound the whole operation, including a slow or oversized response body. */
        async function requestRoute(path, options, root = ROUTE, view) {
            const controller = new AbortController();
            const hostRoute = root === ROUTE;
            const readOnly = hostRoute && (options.method ?? 'GET') === 'GET';
            // Client slots can mount before webServer routes during install/reload.
            // Replay only reads that received the host's fallback, never mutations
            // or valid JSON errors from an already mounted handler.
            const retryDelays = [250, 750, 1500, 2500];
            // Keep the transport tied to its owner's lifetime even when the reply
            // settles before a deferred navigation/configuration cleanup cancels it.
            const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
            const timeoutMs = path === '/models/test' ? 210000 : ['/accounts/check-all', '/checkin/claim-all', '/accounts/preview', '/accounts/import'].includes(path) ? 300000 : 60000;
            const timer = setTimeout(() => controller.abort(new Error(t('request.timeout'))), timeoutMs);
            let retryTimer;
            let reader;
            let onAbort;
            const cancelled = new Promise((_, reject) => {
                onAbort = () => {
                    if (reader)
                        void reader.cancel().catch(() => { });
                    clearTimeout(retryTimer);
                    reject(signal.reason ?? new Error(t('request.timeout')));
                };
                signal.addEventListener('abort', onAbort, { once: true });
            });
            const wait = (operation) => Promise.race([operation, cancelled]);
            try {
                for (let attempt = 0;; attempt++) {
                    signal.throwIfAborted();
                    // A missing route may be served as a cacheable HTML app shell. Do not
                    // reuse that response after the plugin has finished registering.
                    const response = await wait(fetch(`${root}${path}`, { ...options, ...(readOnly && { cache: 'no-store' }), signal, redirect: 'error' }));
                    if (response.status === 304 && view?.tag && options.headers['If-None-Match'] === view.tag) {
                        signal.throwIfAborted();
                        return view.value;
                    }
                    // A full enterprise catalog includes both the 16 MiB selection and
                    // display metadata. Keep the smaller bound for ordinary responses.
                    const limit = path === '/models' || path.startsWith('/models?') ? 32 * 1024 * 1024
                        : path === '/accounts/export' ? 2 * accountFileLimit + 65536 : 8 * 1024 * 1024;
                    const readBody = async () => {
                        if (!response.body?.getReader) {
                            const text = await response.text();
                            if (new Blob([text]).size > limit)
                                throw new Error(t('request.tooLarge'));
                            return text;
                        }
                        reader = response.body.getReader();
                        let bytes = 0;
                        const decoder = new TextDecoder();
                        let text = '';
                        while (true) {
                            const part = await reader.read();
                            signal.throwIfAborted();
                            if (part.done)
                                return text + decoder.decode();
                            bytes += part.value.byteLength;
                            if (bytes > limit) {
                                void reader.cancel().catch(() => { });
                                throw new Error(t('request.tooLarge'));
                            }
                            text += decoder.decode(part.value, { stream: true });
                        }
                    };
                    // One cancellation race for the entire body, including large catalogs.
                    signal.throwIfAborted();
                    let text;
                    try {
                        text = await wait(readBody());
                    }
                    finally {
                        reader?.releaseLock();
                        reader = undefined;
                    }
                    signal.throwIfAborted();
                    let payload;
                    try {
                        payload = JSON.parse(text);
                    }
                    catch (error) {
                        if (!(error instanceof SyntaxError))
                            throw error;
                        const status = response.status;
                        if (hostRoute && (status === 401 || status === 403)) {
                            throw Object.assign(new Error(t(status === 401 ? 'request.hostUnauthorized' : 'request.hostForbidden')), { status });
                        }
                        const html = response.headers?.get?.('content-type')?.split(';')[0].trim().toLowerCase() === 'text/html'
                            || /^\s*(?:<!doctype\s+html\b|<html\b)/i.test(text);
                        const unavailable = hostRoute && (response.ok && html || [404, 502, 503, 504].includes(status));
                        if (readOnly && unavailable && attempt < retryDelays.length) {
                            await wait(new Promise(resolve => { retryTimer = setTimeout(resolve, retryDelays[attempt]); }));
                            continue;
                        }
                        const message = unavailable ? t('request.hostUnavailable')
                            : response.ok ? `${path}: ${t('request.invalidResponse')}` : `${path}: HTTP ${status}`;
                        throw Object.assign(new Error(message), { status });
                    }
                    if (!response.ok) {
                        const detail = path.startsWith('/officeace/auth/') ? { code: payload?.code } : {};
                        const fallback = hostRoute && (response.status === 401 || response.status === 403)
                            ? t(response.status === 401 ? 'request.hostUnauthorized' : 'request.hostForbidden') : `${path}: HTTP ${response.status}`;
                        throw Object.assign(new Error(payload?.error ?? fallback), { status: response.status, ...detail });
                    }
                    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
                        throw Object.assign(new Error(`${path}: ${t('request.invalidResponse')}`), { status: response.status });
                    }
                    if (view && !signal.aborted && payload?.ok === true && Array.isArray(payload.models)) {
                        view.tag = response.headers?.get?.('etag') || undefined;
                        view.value = payload;
                    }
                    return payload;
                }
            }
            finally {
                clearTimeout(timer);
                clearTimeout(retryTimer);
                signal.removeEventListener('abort', onAbort);
                reader?.releaseLock();
            }
        }
        /** POST JSON to one plugin route. */
        async function postRoute(path, body, options = {}) {
            return requestRoute(path, {
                ...options,
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json' },
                body: JSON.stringify(body ?? {}),
            });
        }
        function promoColorStyle(value) {
            if (typeof value !== 'string' || !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value))
                return undefined;
            const color = value.length === 4 ? `#${[...value.slice(1)].map((digit) => `${digit}${digit}`).join('')}` : value;
            return { color, borderColor: color, backgroundColor: `${color}18` };
        }
        /** The picker and settings page read this same local view of the catalog. */
        let promoCatalogCache = null;
        let promoCatalogCacheAt = 0;
        let promoCatalogRequest = null;
        async function loadPromoCatalog(force = false) {
            if (!force && promoCatalogCache && Date.now() - promoCatalogCacheAt < 60000)
                return promoCatalogCache;
            if (promoCatalogRequest)
                return promoCatalogRequest;
            promoCatalogRequest = getRoute('/models?view=promotions').then((response) => {
                promoCatalogCache = new Map((response.models ?? []).map((model) => [model.id, model.promo ?? null]));
                promoCatalogCacheAt = Date.now();
                return promoCatalogCache;
            }).finally(() => { promoCatalogRequest = null; });
            return promoCatalogRequest;
        }
        function ModelPromoLabel({ provider, model, placement, selected }) {
            const [promoState, setPromoState] = useState({ id: null, value: null });
            const promo = promoState.id === model?.id ? promoState.value : null;
            useEffect(() => {
                if (!selected || provider?.id !== PROVIDER_ID || !model?.id) {
                    setPromoState({ id: null, value: null });
                    return undefined;
                }
                // Tag the value with its model so a render for a new id cannot show
                // the previous model's badge before this effect runs.
                setPromoState({ id: model.id, value: null });
                let live = true;
                const update = async (force = false) => {
                    try {
                        const promotions = await loadPromoCatalog(force);
                        if (live)
                            setPromoState({ id: model.id, value: promotions.get(model.id) ?? null });
                    }
                    catch {
                        if (live)
                            setPromoState({ id: model.id, value: null });
                    }
                };
                void update();
                const timer = setInterval(() => void update(true), 60000);
                return () => { live = false; clearInterval(timer); };
            }, [provider?.id, model?.id, selected]);
            const isCodearts = provider?.id === PROVIDER_ID;
            const providerBadge = isCodearts ? null : model?.badge;
            const badgeTextValue = providerBadge?.text;
            const badgeText = typeof badgeTextValue === 'string'
                ? badgeTextValue
                : badgeTextValue && (badgeTextValue[isChinese() ? 'zh' : 'en'] ?? badgeTextValue.en ?? badgeTextValue.zh) || '';
            const providerBadgeNode = providerBadge && badgeText
                ? h('span', { className: `dcad-picker-badge dcad-picker-badge-${providerBadge.tone ?? 'info'}`, title: badgeText, 'aria-label': badgeText }, badgeText)
                : null;
            const promoText = promo
                ? placement === 'option' || placement === 'menu'
                    ? (isChinese() ? promo.shortLabel : promo.shortLabelEn) || promo.shortLabel || promo.label
                    : (isChinese() ? promo.label : promo.labelEn) || promo.label
                : '';
            const promoTitle = promo?.tooltip?.[isChinese() ? 'zh' : 'en'] || promo?.tooltip?.zh || promo?.tooltip?.en || promoText;
            const promoNode = isCodearts && selected && promo && promoText
                ? h('span', {
                    className: 'dcad-picker-promo',
                    style: promoColorStyle(promo.color),
                    title: promoTitle,
                    role: 'img',
                    'aria-label': promoText,
                }, promoText)
                : null;
            return h('span', { className: 'dcad-picker-model-label', title: provider?.name }, placement === 'trigger' ? providerBadgeNode : null, model?.name ?? model?.id ?? '', promoNode, placement !== 'trigger' ? providerBadgeNode : null);
        }
        /** Format an epoch-ms instant in the browser's own zone. */
        function formatTime(ms) {
            if (!ms)
                return '—';
            try {
                return new Date(ms).toLocaleString();
            }
            catch {
                return String(ms);
            }
        }
        /** Relative labels stay short; the full local timestamp remains in the title. */
        function relativeTime(ms, now = Date.now()) {
            if (!Number.isFinite(ms) || ms <= 0)
                return '—';
            const minutes = Math.floor(Math.max(0, now - ms) / 60000);
            if (minutes < 1)
                return t('time.justNow');
            if (minutes < 60)
                return t('time.minutesAgo').replace('{count}', minutes);
            if (minutes < 1440)
                return t('time.hoursAgo').replace('{count}', Math.floor(minutes / 60));
            return t('time.daysAgo').replace('{count}', Math.floor(minutes / 1440));
        }
        /** Keep only the last successful value for the same credential identity. */
        function keepCredit(previous, next) {
            if (!next)
                return next;
            if (next.stale === true)
                return { ...next, credit: null, creditCheckedAt: null, creditStale: false };
            if (next.credit && Number.isFinite(next.credit.remain)) {
                return { ...next, creditCheckedAt: next.creditCheckedAt ?? Date.now(), creditStale: false };
            }
            const identity = (value) => value?.creditIdentity ?? value?.id ?? value?.accountId ?? value?.source;
            const key = identity(next);
            if (key && key === identity(previous) && previous.credit) {
                return { ...next, credit: previous.credit, creditCheckedAt: previous.creditCheckedAt, creditStale: true };
            }
            return { ...next, credit: null, creditCheckedAt: null, creditStale: false };
        }
        function mergeCredits(path, previous, next) {
            if (path === '/account')
                return keepCredit(previous, next);
            if (path === '/accounts') {
                const old = new Map((previous?.accounts ?? []).map((account) => [account.id, account]));
                return { ...next, accounts: (next.accounts ?? []).map((account) => keepCredit(old.get(account.id), account)) };
            }
            return next;
        }
        function staleCredits(path, previous) {
            if (!previous)
                return previous;
            if (path === '/account')
                return { ...previous, creditStale: !!previous.credit };
            if (path === '/accounts')
                return {
                    ...previous,
                    // An account read also carries check-in eligibility. Once that read
                    // fails, an old claimable/ready value is unsafe to act on.
                    accounts: previous.accounts.map((account) => ({
                        ...account,
                        creditStale: !!account.credit,
                        checkin: null,
                    })),
                };
            return previous;
        }
        /** A diagnostic balance read leaves other accounts and check-in results alone. */
        function syncPoolBalance(pool, id, value) {
            if (!id || !pool)
                return pool;
            const accounts = pool.accounts.map(row => {
                if (row.id !== id || row.stale)
                    return row;
                if (value?.stale || (value?.ok && (value.source !== 'file' || value.accountId !== id ||
                    value.creditIdentity !== row.creditIdentity))) {
                    return { ...row, credit: null, creditCheckedAt: null, creditStale: false,
                        health: { state: 'unknown' }, checkin: null, stale: true, error: null };
                }
                const credit = value?.ok && value.credit;
                const health = value?.health ?? { state: !credit ? 'unknown' : credit.remain <= 0 ? 'insufficient' : 'available' };
                return keepCredit(row, {
                    ...row, health, error: value?.error ?? null, creditCheckedAt: value?.creditCheckedAt,
                    credit: credit ? { ...credit, expiring: credit.expiringTotal ?? 0 } : null,
                    // A failed balance read also invalidates any check-in eligibility
                    // that the previous /accounts snapshot carried for this row.
                    checkin: value?.ok ? row.checkin : null,
                });
            });
            return { ...pool, accounts };
        }
        function CreditStatus({ account, now = Date.now() }) {
            if (account?.creditFailed && !account.credit) {
                return h('span', { className: 'dcad-credit-status', role: 'status' }, t('credit.unavailable'));
            }
            if (!account?.creditStale)
                return null;
            return h('span', { className: 'dcad-credit-status', title: t('credit.refreshFailed') }, t('credit.lastResult'), account.creditCheckedAt ? h('time', { dateTime: new Date(account.creditCheckedAt).toISOString(), title: `${t('credit.updated')} ${formatTime(account.creditCheckedAt)}` }, ` · ${relativeTime(account.creditCheckedAt, now)}`) : null);
        }
        // Keep the threshold local to each provider. Balances are never persisted here.
        const parseThreshold = (value) => /^\d+(?:\.\d{1,2})?$/.test(value) && Number(value) <= Number.MAX_SAFE_INTEGER ? Number(value) : null;
        function createCreditThreshold(key) {
            const listeners = new Set();
            let fallback;
            function read() {
                if (fallback !== undefined)
                    return fallback;
                try {
                    return parseThreshold(window.localStorage.getItem(key) ?? '') ?? 0;
                }
                catch {
                    return 0;
                }
            }
            function publish() {
                for (const notify of listeners)
                    notify();
            }
            function onChange(event) {
                if (event.key !== key && event.key !== null)
                    return;
                try {
                    if (event.storageArea !== window.localStorage)
                        return;
                }
                catch {
                    return;
                }
                publish();
            }
            function subscribe(listener) {
                if (!listeners.size)
                    window.addEventListener?.('storage', onChange);
                listeners.add(listener);
                return () => {
                    listeners.delete(listener);
                    if (!listeners.size)
                        window.removeEventListener?.('storage', onChange);
                };
            }
            function save(amount) {
                try {
                    window.localStorage.setItem(key, String(amount));
                    fallback = undefined;
                }
                catch {
                    fallback = amount;
                }
                // The browser only sends storage events to other windows.
                publish();
            }
            return { read, subscribe, save, get sessionOnly() { return fallback !== undefined; } };
        }
        const codeArtsThreshold = createCreditThreshold('dsh-codearts-dock.lowCreditThreshold');
        const officeThreshold = createCreditThreshold('dsh-codearts-dock.officeace.lowCreditThreshold');
        function useCreditThreshold(store = codeArtsThreshold) {
            return useSyncExternalStore(store.subscribe, store.read);
        }
        function isLowCredit(account, threshold) {
            return threshold > 0 && !account?.creditStale && Number.isFinite(account?.credit?.remain) && account.credit.remain < threshold;
        }
        function CreditAlerts({ accounts, threshold, external = '', store = codeArtsThreshold }) {
            const [draft, setDraft] = useState(undefined);
            const [saved, setSaved] = useState(undefined);
            const amount = parseThreshold(draft ?? String(threshold));
            const known = accounts.filter(account => Number.isFinite(account.credit?.remain) && !account.creditStale);
            const low = known.filter(account => isLowCredit(account, threshold));
            const expiring = known.map(account => account.credit.expiring ?? account.credit.expiringTotal)
                .filter(amount => Number.isFinite(amount) && amount > 0);
            const total = expiring.reduce((sum, amount) => sum + amount, 0);
            const save = event => {
                event.preventDefault();
                if (amount === null)
                    return;
                store.save(amount);
                setSaved(amount);
                setDraft(undefined);
            };
            return h('div', { className: 'dcad-credit-alerts' }, h('details', null, h('summary', null, threshold ? t('credit.alertOn').replace('{amount}', formatCredits(threshold)) : t('credit.alertOff')), h('form', { className: 'dcad-row', onSubmit: save, noValidate: true }, h('label', null, t('credit.alertLabel'), h('input', {
                className: 'dcad-input', type: 'number', step: '0.01', min: 0, value: draft ?? String(threshold),
                'aria-label': t('credit.alertLabel'), 'aria-invalid': amount === null,
                onChange: event => { setDraft(event.target.value); setSaved(undefined); },
            })), h('button', { type: 'submit', className: 'dcad-btn-xs', disabled: amount === null }, t('credit.alertSave'))), h('p', { className: 'dcad-hint' }, t('credit.alertHint')), amount === null ? h('span', { className: 'dcad-danger', role: 'alert' }, t('credit.alertInvalid'))
                : amount !== threshold ? h('span', { className: 'dcad-hint', role: 'status' }, t('credit.alertDraft'))
                    : store.sessionOnly ? h('span', { role: 'status' }, t('credit.alertSession'))
                        : saved === threshold ? h('span', { role: 'status' }, t(threshold ? 'credit.alertSaved' : 'credit.alertDisabled')) : null), external && known.length ? h('span', null, t('credit.externalBalance').replace('{source}', external).replace('{amount}', formatCredits(known[0].credit.remain))) : null, low.length ? h('span', { className: 'dcad-msg-warn', role: 'status', 'aria-live': 'polite' }, t('credit.lowCount').replace('{count}', String(low.length))) : null, expiring.length ? h('span', { className: 'dcad-msg-warn', title: t('pool.expiringHint') }, t('credit.expiringCount').replace('{count}', String(expiring.length)).replace('{amount}', formatCredits(total))) : null, threshold > 0 && !known.length ? h('span', { className: 'dcad-hint', role: 'status' }, t('credit.alertPaused')) : null);
        }
        /**
         * Render a credit balance.
         *
         * One format string per locale instead of gluing a translated noun between
         * two numbers: word order differs by language, and the previous shape
         * produced "7425.22 剩余 / 7600 共" in Chinese and "7425.22 remaining /
         * 7600 of" in English. Grouping separators keep five-figure balances
         * readable at a glance.
         */
        function formatBalance(credit) {
            if (!credit)
                return '';
            const remain = Number.isFinite(credit.remain) ? credit.remain.toLocaleString() : '—';
            const total = Number.isFinite(credit.total) ? credit.total.toLocaleString() : '—';
            return t('account.creditBalance').replace('{remain}', remain).replace('{total}', total);
        }
        // Match the Host's refreshIntervalMs range and default for older responses.
        function pollInterval(value) {
            return Number.isInteger(value) && value >= 60000 && value <= 86400000 ? value : 300000;
        }
        /** Compact a token count: 1048576 -> "1M". */
        function formatTokens(value) {
            if (typeof value !== 'number' || value <= 0)
                return '—';
            if (value >= 1048576)
                return `${Math.round(value / 1048576 * 10) / 10}M`;
            if (value >= 1024)
                return `${Math.round(value / 1024 * 10) / 10}K`;
            return String(value);
        }
        /**
         * The plugin's stylesheet.
         *
         * The layout rules for the card, the section tabs, the account table and the
         * model rows are taken from dsh-connect-workbuddy (MIT, Copyright (c) 2026
         * LaoDing, https://github.com/dingminhua/dsh-connect-workbuddy) so that the
         * two connector cards read as siblings in the same settings panel. Class
         * names are this plugin's own (`dcad-` prefix); the declarations, the values
         * and the reasoning behind them are that project's.
         *
         * Shipped through the Client `styles` builtin rather than as inline style
         * objects: the Client contract cannot import the design system, so the
         * design system is reproduced here in CSS. Inline styles cannot express
         * `:hover`, `:focus-visible`, `:has()` or media queries, which is exactly
         * the feedback a control needs to feel like part of the shell.
         *
         * Every colour is a theme token with a literal fallback, so the page also
         * survives a host that renames one.
         */
        const CSS = `
/* The app ships no global reset, so a padded, bordered element with width:100%
   overflows its container by exactly its padding plus border. Every box here
   opts in explicitly. */
.dcad-page,.dcad-page *{box-sizing:border-box}

/* ---- shared shell ------------------------------------------------------ */
.dcad-page,.dcad-chip{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
/* Native controls inherit the host's root color-scheme. Do not override it
   from the OS preference: the app may deliberately use the opposite theme. */
.dcad-page,.dcad-chip{
  --dcad-accent-bg:color-mix(in srgb,var(--dsw-alias-brand-primary,#5686fe) 12%,transparent);
  --dcad-accent-border:color-mix(in srgb,var(--dsw-alias-brand-primary,#5686fe) 38%,transparent);
}
.dcad-settings{container:dcad-settings / inline-size;width:100%;min-width:0;max-width:100%}
.dcad-page{min-width:0;max-width:100%;display:flex;flex-direction:column;gap:18px;color:var(--dsw-alias-label-primary,#e6e6e6);font-size:13px;line-height:1.6}
.dcad-head{display:flex;flex-direction:column;gap:4px}
.dcad-title{margin:0;font-size:16px;font-weight:500;line-height:24px}
.dcad-hint{margin:0;color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:18px}
.dcad-brand{display:flex;align-items:center;justify-content:space-between;gap:18px;min-width:0;padding:8px 0 10px}
.dcad-brand-main{display:flex;align-items:center;gap:18px;min-width:0}
.dcad-brand-icon{display:block;width:72px;height:72px;flex:none;object-fit:cover;border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:16px}
.dcad-brand-copy{display:flex;flex-direction:column;gap:3px;min-width:0}
.dcad-brand-title{margin:0;font-size:20px;font-weight:650;line-height:1.4;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dcad-brand-subtitle{margin:0;color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:18px}
.dcad-brand-actions{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:12px;flex:none;max-width:100%}
.dcad-brand-update{font:inherit;font-size:12px;color:var(--dsw-alias-brand-primary,#5686fe);white-space:nowrap}
button.dcad-brand-update{cursor:pointer;border:0;padding:4px 0;background:transparent}
button.dcad-brand-update:is(:hover,:focus-visible){text-decoration:underline}
.dcad-brand-encourage{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 8px;
  border:.5px solid var(--dsw-alias-border-l3,var(--dsw-alias-border-l2,#36373b));border-radius:var(--dsw-radius-sm,8px);
  color:var(--dsw-alias-label-secondary,#b6b8be);font-size:12px;line-height:16px;text-decoration:none;white-space:nowrap;
}
.dcad-brand-encourage:is(:hover,:focus-visible){
  color:var(--dsw-alias-label-primary,#e6e6e6);border-color:var(--dsw-alias-label-tertiary,#999);
  background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));text-decoration:none;
}
.dcad-brand-encourage:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}
.dcad-brand-encourage svg{flex:none;fill:currentColor}
.dcad-brand-star{color:var(--dsw-alias-label-tertiary,#999);transition:color .12s ease}
.dcad-brand-encourage:is(:hover,:focus-visible) .dcad-brand-star{color:#e3b341}
.dcad-card{
  box-sizing:border-box;
  border:1px solid var(--dsw-alias-border-l2,#36373b);
  border-radius:12px;background:var(--dsw-alias-bg-layer-3,#202126);
  padding:14px 16px;display:flex;flex-direction:column;gap:12px;
}

.dcad-pool-member{flex:none;width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-brand-primary,#5686fe);cursor:pointer}
.dcad-pool-member:disabled{cursor:default}
.dcad-pool-auto-control{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dcad-pool-member-count{font-size:11px;font-weight:400;color:var(--dsw-alias-label-tertiary,#999)}
.dcad-auth-methods{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dcad-auth-methods:lang(zh) .dcad-btn-xs[aria-pressed]{min-width:calc(6em + 22px)}
.dcad-auth-methods .dcad-btn-xs,.dcad-account-tools-bar .dcad-btn{max-width:100%;white-space:normal;overflow-wrap:anywhere}
.dcad-auth-methods .dcad-btn-xs[aria-pressed="true"]{border-color:var(--dsw-alias-brand-primary,#5686fe);color:var(--dsw-alias-brand-primary,#5686fe);background:var(--dcad-accent-bg)}
.dcad-auth-pending{display:flex;flex-direction:column;gap:12px}
.dcad-auth-copy{display:flex;flex-direction:column;gap:4px}
.dcad-link{color:var(--dsw-alias-brand-primary,#5686fe);font-size:12px;line-height:18px;text-decoration:underline;overflow-wrap:anywhere}
.dcad-auth-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dcad-model-batch{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.dcad-catalog-changes{border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:8px;padding:10px 12px}
.dcad-catalog-change{font-size:12px;padding:8px 0;border-top:1px solid var(--dsw-alias-border-l1,#2c2d31);overflow-wrap:anywhere}
.dcad-checkin-details{font-size:12px}.dcad-checkin-detail-item{border-top:1px solid var(--dsw-alias-border-l1,#2c2d31);padding-top:9px;display:flex;flex-direction:column;gap:4px}

/* ---- account pool rows ------------------------------------------------
   One row per account, two lines each: identity on the first, what the account
   can do right now on the second. The reference lays its pool out this way, so
   a long account name never pushes the figures out of alignment. */
.dcad-pool-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap}
.dcad-pool-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dcad-pool-card-title{margin:0;font-size:15px;font-weight:600;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dcad-pool-actions-group{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dcad-pool-modebar{display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px;padding:10px 12px;border-radius:10px;background:var(--dsw-alias-bg-layer-1,#202126)}
.dcad-pool-modebar details[open]{flex:1 1 100%;order:1}
.dcad-pool-modebar-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-height:22px;margin-inline-start:auto}
.dcad-pool-modebar-label{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dcad-pool-modebar-note{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dcad-pool-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dcad-pool-toolbar:has(>button:nth-of-type(3)){display:grid;grid-template-columns:repeat(3,max-content);justify-content:start}
.dcad-pool-toolbar>button{white-space:normal}
.dcad-pool-toolbar:has(>button:nth-of-type(3))>button:nth-of-type(1){min-width:142px}
.dcad-pool-toolbar:has(>button:nth-of-type(3))>button:nth-of-type(2){min-width:118px}
.dcad-pool-toolbar:where(:lang(zh)):has(>button:nth-of-type(3))>button:nth-of-type(1){min-width:94px}
.dcad-pool-toolbar:where(:lang(zh)):has(>button:nth-of-type(3))>button:nth-of-type(2){min-width:70px}
.dcad-pool-toolbar>.dcad-hint{grid-column:1/-1}
.dcad-credit-alerts{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary,#b6b8be)}
.dcad-credit-alerts details{min-width:0;max-width:100%}
.dcad-credit-alerts summary{cursor:pointer}
.dcad-credit-alerts .dcad-row{margin:6px 0;flex-wrap:wrap}
.dcad-credit-alerts label{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.dcad-credit-alerts .dcad-input{width:108px}
.dcad-checkin-next{display:block;margin:3px 0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#b6b8be);overflow-wrap:anywhere}
.dcad-account-tools{display:flex;flex-direction:column;gap:10px}
.dcad-start{display:flex;flex-direction:column;gap:10px;min-width:0}
.dcad-start-title{font-size:17px;font-weight:600;margin:0}
.dcad-start .dcad-btn,.dcad-add-tools .dcad-btn{align-self:flex-start}
.dcad-account-tools .dcad-auth-more[open] > summary{margin-block-end:6px}
.dcad-account-tools .dcad-auth-more .dcad-link{display:inline-block;margin-top:6px}
.dcad-summary-item .dcad-btn{align-self:flex-start;margin-top:6px}
.dcad-diagnostic-recovery{min-width:0;overflow-wrap:anywhere}
.dcad-diagnostic-recovery .dcad-row{justify-content:space-between}
.dcad-diagnostic-recovery .dcad-checkin-row{justify-content:flex-start;align-items:baseline;gap:6px 18px}
.dcad-checkin-row .dcad-pool-probe-cell{align-self:baseline}
.dcad-diagnostic-recovery .dcad-account-tools{border-top:1px solid var(--dsw-alias-border-l2,#36373b);padding-top:10px}
.dcad-diagnostic-recovery .dcad-btn-xs{flex-shrink:0}
.dcad-account-name-form .dcad-transfer-list{margin:0;overflow-wrap:anywhere}
.dcad-add-tools .dcad-auth-methods{margin-block:10px 14px}
.dcad-add-tools .dcad-auth-pending .dcad-hint,.dcad-start .dcad-hint{color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dcad-account-tools-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;border:1px dashed var(--dsw-alias-border-l2,#3a3d45);border-radius:12px;padding:6px 10px}
.dcad-add-tools:not([open]){display:none}
.dcad-add-tools>summary{display:none}
.dcad-switch{
  appearance:none;position:relative;flex:none;width:38px;height:22px;margin:0;padding:0;
  border:0;border-radius:999px;background:var(--dsw-alias-border-l2,#3a3d45);cursor:pointer;
  transition:background .18s;
}
.dcad-switch::after{
  content:'';position:absolute;top:3px;left:3px;width:16px;height:16px;
  border-radius:50%;background:var(--dsw-alias-switch-thumb,#fff);box-shadow:0 1px 3px rgba(0,0,0,.3);
  transition:transform .18s,background .18s;
}
.dcad-switch-on{background:var(--dsw-alias-brand-primary,#5686fe)}
/* Use the host's blue accent in dark mode so the white thumb remains clear. */
:where([data-ds-dark-theme],[data-theme="dark"]) .dcad-switch-on{background:var(--dsw-alias-brand-primary-new-colorprimary-new-color,#5686fe)}
.dcad-switch-on::after{transform:translateX(16px);background:#fff}
.dcad-switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}
.dcad-switch:disabled{cursor:default;opacity:.4}
.dcad-pool-account-row{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.dcad-pool-account-name{min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.dcad-account-name-dialog{
  box-sizing:border-box;width:400px;max-width:calc(100vw - 32px);max-height:calc(100vh - 32px);
  padding:24px;border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:12px;
  background:var(--dsw-alias-bg-overlay,#26282e);color:var(--dsw-alias-label-primary,#e6e6e6);
  box-shadow:0 16px 48px rgba(0,0,0,.24);font:inherit;
}
.dcad-account-name-dialog::backdrop{background:rgba(0,0,0,.45)}
.dcad-account-name-form{display:flex;flex-direction:column;gap:20px}
.dcad-account-name-title{margin:0;font-size:16px;line-height:24px;font-weight:600}
.dcad-account-name-field{display:flex;flex-direction:column;gap:8px;font-size:13px}
.dcad-account-name-dialog .dcad-account-name-input{box-sizing:border-box;width:100%;min-width:0;font-family:inherit}
.dcad-account-name-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px}
.dcad-pool-switching{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dcad-pool-probe{
  grid-area:probe;
  display:flex;align-items:center;gap:7px 12px;flex-wrap:wrap;
  font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary,#999);
  min-width:0;overflow-wrap:anywhere;
}
/* Long check-in messages wrap before they encroach on the action buttons. */
.dcad-pool-probe-cell{grid-area:checkin;min-width:0;max-width:100%;align-self:center;justify-self:start;text-align:left}
.dcad-pool-probe-cell .dcad-btn-xs{max-width:100%;white-space:normal}
.dcad-checkin-badge{display:inline-flex;align-items:center;gap:4px;padding:1px 8px;border:1px solid transparent;border-radius:12px;font-size:12px;line-height:18px;font-weight:500;max-width:100%}
.dcad-checkin-done{color:var(--dsw-alias-state-success-primary,#3fb950)}
.dcad-checkin-pending,.dcad-checkin-progress{color:var(--dsw-alias-state-warn-primary,#e8b34b)}
.dcad-checkin-error{color:var(--dsw-alias-state-error-primary,#e5534b)}
.dcad-checkin-done,.dcad-checkin-pending,.dcad-checkin-progress,.dcad-checkin-error{border-color:color-mix(in srgb,currentColor 32%,transparent);background:color-mix(in srgb,currentColor 8%,transparent)}
.dcad-checkin-none,.dcad-checkin-unknown{color:var(--dsw-alias-label-secondary,#b6b8be);border-color:var(--dsw-alias-border-l2,#36373b);background:var(--dsw-alias-bg-layer-1,#1c1d21)}
.dcad-pool-probe-main{
  display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;
  font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary,#999);
  min-width:0;overflow-wrap:anywhere;
}
.dcad-checkin-details{max-width:100%}
.dcad-checkin-details>summary{display:list-item;cursor:pointer}
.dcad-checkin-details>summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}
.dcad-checkin-details-body{max-width:260px;font-size:11px;line-height:17px;white-space:pre-line;overflow-wrap:anywhere;margin-top:6px;color:var(--dsw-alias-label-secondary,#b6b8be)}
.dcad-pool-credits-row{
  grid-area:credits;align-self:center;
  display:flex;flex-direction:row;flex-wrap:wrap;align-items:baseline;
  justify-content:flex-end;gap:2px 6px;min-width:0;
  justify-self:end;text-align:right;font-variant-numeric:tabular-nums;
}
.dcad-pool-amount{display:inline-flex;gap:6px;align-items:baseline;max-width:100%;overflow-wrap:anywhere}
.dcad-pool-credit-label{font-size:12px;font-weight:400;color:var(--dsw-alias-label-tertiary,#999)}
/* Keep the amount flush right when the expiry notice needs its own line. */
.dcad-pool-credits-row .dcad-tag-row{
  display:flex;justify-content:flex-end;max-width:100%;
}
.dcad-pool-credits-row .dcad-tag{white-space:normal;overflow-wrap:anywhere}
/* A small state chip on the name line, and a filled pill for "current". */
.dcad-pool-tag{
  flex:none;padding:1px 7px;border-radius:6px;
  background:var(--dsw-alias-bg-layer-3,#2a2c33);
  font-size:10px;line-height:16px;color:var(--dsw-alias-label-tertiary,#999);
}
.dcad-badge{
  flex:none;padding:2px 9px;border-radius:999px;
  font-size:12px;line-height:18px;font-weight:500;
  color:var(--dsw-alias-brand-primary,#5686fe);
  background:var(--dcad-accent-bg);
  border:1px solid var(--dcad-accent-border);
}

/* ---- switch row -------------------------------------------------------
   The platform checkbox, sized and drawn by the engine via accent-color. The
   reference never paints its own toggle: that is what makes the box match the
   reader's OS instead of looking like a painted square. */
/* The file input is visually hidden, not display:none: a display:none input
   cannot be opened by script in every engine, and this one is clicked by the
   button above it. */
.dcad-file-input{
  position:absolute;width:1px;height:1px;padding:0;margin:-1px;
  overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;
}
.dcad-transfer-dialog{display:flex;flex-direction:column;gap:16px;min-width:0}
.dcad-transfer-list{
  list-style:none;margin:0;padding:0;max-height:min(40vh,320px);overflow:auto;
  border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:8px;
}
.dcad-transfer-list li{padding:8px 12px;overflow-wrap:anywhere}
.dcad-transfer-list li+li{border-top:1px solid var(--dsw-alias-border-l1,#2c2d31)}
.dcad-transfer-list .dcad-hint{display:block}
/* ---- model rows ---------------------------------------------------- */
.dcad-model-head{
  display:flex;align-items:center;justify-content:space-between;
  flex-wrap:wrap;gap:12px;row-gap:8px;min-width:0;
}
.dcad-model-controls{
  display:flex;align-items:center;flex-wrap:wrap;
  gap:8px;row-gap:6px;min-width:0;flex:none;margin-inline-start:auto;
}
.dcad-model-details{
  display:flex;align-items:center;justify-content:space-between;
  gap:12px;min-width:0;padding-inline-start:22px;
}
.dcad-model-check{
  margin:0;flex:none;width:16px;height:16px;
  accent-color:var(--dsw-alias-brand-primary,#5686fe);
}
.dcad-model-ratio{color:var(--dsw-alias-label-tertiary,#999);font-size:11px;font-weight:400;line-height:16px;flex:none}
.dcad-model-flag{
  display:inline-flex;align-items:center;gap:5px;flex:none;
  font-size:11px;line-height:16px;
  color:var(--dsw-alias-label-secondary,#c6c9d0);
  padding:2px 6px;border:1px solid var(--dsw-alias-border-l2,#36373b);
  border-radius:6px;background:transparent;
  cursor:pointer;transition:border-color .15s;
}
.dcad-model-flag:hover:not(:has(input:disabled)){
  border-color:var(--dsw-alias-label-dimmed,#777);
}
.dcad-model-flag input[type="checkbox"]{
  margin:0;width:13px;height:13px;flex:none;
  accent-color:var(--dsw-alias-brand-primary,#5686fe);cursor:pointer;
}
.dcad-model-flag input[type="checkbox"]:disabled{cursor:default;opacity:.6}
.dcad-model-flag-on{
  border-color:var(--dcad-accent-border);
  color:var(--dsw-alias-brand-primary,#5686fe);
}
.dcad-card-plain{border-color:transparent;background:transparent;padding:0}
.dcad-card-title{margin:0;font-size:13px;font-weight:600;line-height:20px}
.dcad-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dcad-fields{display:flex;gap:8px;flex-wrap:wrap}
/* Every field grows equally and may shrink: a fixed 220px basis forced the row to
   wrap on a narrow card even when the inputs would have fitted. */
.dcad-fields .dcad-input{flex:1 1 160px;min-width:120px}
.dcad-label{font-size:12px;color:var(--dsw-alias-label-tertiary,#999);line-height:18px}
.dcad-input{
  box-sizing:border-box;width:100%;
  font-size:12px;line-height:20px;
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  padding:4px 8px;border-radius:6px;
  border:1px solid var(--dsw-alias-border-l2,#3a3d45);
  background:var(--dsw-alias-bg-l1,var(--dsw-alias-bg-layer-1,#1c1d21));
  color:var(--dsw-alias-label-primary,#e8e9ed);
  transition:border-color .15s;
}
.dcad-input::placeholder{color:var(--dsw-alias-label-tertiary,#999);opacity:1}
.dcad-input:hover:not(:disabled){border-color:var(--dsw-alias-label-dimmed,#777)}
.dcad-input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px;border-color:var(--dsw-alias-brand-primary,#5686fe)}
.dcad-input:disabled{opacity:.55;cursor:default}
.dcad-input option,.dcad-effort-select option{background:var(--dsw-alias-bg-layer-2,#232529);color:var(--dsw-alias-label-primary,#e6e6e6)}
.dcad-page input[type="checkbox"]:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}

/* ---- buttons -----------------------------------------------------------
   A shared base plus one modifier per weight, so a row of buttons has one
   height, one radius and one transition instead of three copies. */
.dcad-btn{
  box-sizing:border-box;appearance:none;font:inherit;font-size:12px;line-height:20px;
  padding:5px 14px;border-radius:8px;min-height:32px;font-weight:500;cursor:pointer;
  border:1px solid var(--dsw-alias-border-l2,#3a3d45);
  background:var(--dsw-alias-bg-layer-2,#232529);
  color:var(--dsw-alias-label-primary,#e6e6e6);
  transition:background .15s,border-color .15s,opacity .15s;
  white-space:nowrap;
}
.dcad-btn:hover:not(:disabled){border-color:var(--dsw-alias-label-dimmed,#777)}
.dcad-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
.dcad-btn:disabled{opacity:.55;cursor:default}
.dcad-btn-primary{
  border-color:transparent;
  /* An INVERTED surface, not a brand fill — the reference's primary is
     label-primary on bg-layer-3, two tokens that are opposite by definition in
     every theme, so the label can never vanish into its own background. */
  background:var(--dsw-alias-label-primary,#e6e6e6);
  color:var(--dsw-alias-bg-layer-3,#2a2c33);
  font-weight:600;
}
.dcad-btn-primary:hover:not(:disabled){opacity:.9}
.dcad-btn-quiet{background:transparent;border-color:transparent;color:var(--dsw-alias-label-tertiary,#999)}
.dcad-btn-quiet:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary,#e6e6e6)}

/* ---- tabs -------------------------------------------------------------
   A TABS STRIP pinned above scrolling content, matched to the reference: 7px
   11px tabs with a 2px transparent bottom border that the active tab fills with
   the accent, a hairline rule under the strip, and sticky positioning so the
   labels stay put while the panel scrolls. The opaque background is
   load-bearing — without it rows slide under the strip and show through the
   gaps between labels. (An earlier revision drew card-shaped cells here; the
   reference does not, and at four sections the cards read as buttons.) */
.dcad-tabs{
  position:sticky;top:-1px;z-index:2;
  display:flex;align-items:stretch;gap:2px;margin:0;max-width:100%;
  overflow-x:auto;overflow-y:hidden;scrollbar-width:none;
  border-bottom:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));
}
/* Harness can use the same white for all three layers. Keep sticky bars opaque. */
.dcad-tabs,.dcad-activity-filters .dcad-input,.dcad-activity-list h3{
  background:var(--dsw-alias-bg-multi-select,var(--dsw-alias-bg-layer-1,#1c1d21));
}
.dcad-tabs::-webkit-scrollbar{display:none}
.dcad-tab{
  appearance:none;font:inherit;cursor:pointer;border:0;background:transparent;
  padding:7px 11px;margin:0;
  border-bottom:2px solid transparent;
  color:var(--dsw-alias-label-tertiary,#999);
  font-size:13px;font-weight:600;line-height:20px;white-space:nowrap;
  transition:color .15s,border-color .15s;
}
.dcad-tab:hover:not(.dcad-tab-on){color:var(--dsw-alias-label-primary,#e6e6e6)}
.dcad-tab:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:-2px}
.dcad-tab-on{
  color:var(--dsw-alias-label-primary,#e6e6e6);
  border-bottom-color:var(--dsw-alias-brand-primary,#5686fe);
}
.dcad-tab-content{display:inline-flex;align-items:center;gap:10px}
.dcad-tab-icon{display:block;width:18px;height:18px;flex:none;color:currentColor}
.dcad-tab-count{min-width:3ch;text-align:start;font-size:11px;font-weight:500;color:var(--dsw-alias-label-tertiary,#999);font-variant-numeric:tabular-nums}
.dcad-picker-model-label{display:inline-flex;align-items:center;gap:4px;min-width:0}
.dcad-picker-promo{display:inline-flex;align-items:center;flex:none;padding:0 6px;border:1px solid currentColor;border-radius:999px;font-size:10px;line-height:15px;white-space:nowrap}

/* ---- data table -------------------------------------------------------
   Tabular figures so the multiplier column lines up digit for digit. */
/* Model rows are CARDS, not table rows — the reference lists models this way and
   a settings column cannot hold six nowrap columns. Each row is a surface on
   bg-layer-2, its facts on one 11px meta line, exactly like the reference. */
/* One bordered box; its first and last rows receive their own corner radii so
   contextual row menus can extend beyond the table without being clipped. */
.dcad-model-page{min-height:100%;padding-bottom:60px;gap:12px}
.dcad-models{
  display:flex;flex-direction:column;
  border:1px solid var(--dsw-alias-border-l2,#36373b);
  border-radius:10px;overflow:hidden;
}
.dcad-model{
  box-sizing:border-box;display:grid;grid-template-columns:minmax(0,1fr);gap:7px;
  padding:10px 12px;background:var(--dsw-alias-bg-layer-2,#232529);
  transition:background-color .16s;
}
.dcad-model + .dcad-model{border-top:1px solid var(--dsw-alias-border-l2,#36373b)}
/* An unticked model stays visible but recedes: it is still a thing you can
   enable, so hiding it would make the catalog feel arbitrary. */
.dcad-model-off{background:var(--dsw-alias-bg-layer-1,#1c1d21)}
/* The model panel's action bar: always present, disabled when clean. */
.dcad-model-actions{
  display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;
  position:sticky;bottom:0;z-index:3;flex-shrink:0;
  gap:12px;row-gap:8px;
  background:var(--dsw-alias-bg-layer-1,#17181b);
  box-shadow:0 -6px 16px rgba(0,0,0,.04);
  border-top:1px solid var(--dsw-alias-border-l2,#36373b);
  padding:12px 0;
}
.dcad-model-actions-buttons{display:flex;align-items:center;justify-content:flex-end;gap:8px}
.dcad-dirty{
  margin-left:8px;padding:0 6px;border-radius:6px;
  font-size:10px;line-height:16px;font-weight:600;
  color:var(--dsw-alias-state-warn-primary,#e8b34b);
  border:1px solid currentColor;
}
.dcad-model-controls label{cursor:pointer}
.dcad-model-controls input[type="checkbox"]:disabled{cursor:default}
.dcad-model-name{
  display:inline-flex;align-items:center;gap:7px;flex-wrap:wrap;
  color:var(--dsw-alias-label-primary,#e6e6e6);
  font-size:13px;font-weight:500;line-height:19px;
  min-width:0;
}
.dcad-model-name b{font-size:13px;font-weight:500;min-width:0;overflow-wrap:anywhere}
.dcad-model-signals{display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap}
.dcad-model-promo{
  display:inline-flex;align-items:center;gap:4px;flex:none;
  border:1px solid transparent;border-radius:999px;padding:1px 7px;
  font-size:10px;font-weight:500;line-height:15px;white-space:nowrap;
}
.dcad-model-promo{color:var(--dsw-alias-state-success-primary,#3fb950);border-color:color-mix(in srgb,currentColor 35%,transparent);background:color-mix(in srgb,currentColor 10%,transparent)}
.dcad-model-promo-half{color:var(--dsw-alias-state-error-primary,#e5534b)}
.dcad-model-promo-info{color:var(--dsw-alias-brand-primary,#5686fe)}
.dcad-model-promo-warning{color:var(--dsw-alias-state-warn-primary,#e8b34b)}
.dcad-model-promo-neutral{color:var(--dsw-alias-label-secondary,#b6b8be);border-color:var(--dsw-alias-border-l2,#36373b);background:var(--dsw-alias-bg-layer-1,#1c1d21)}
.dcad-effort{display:inline-flex;align-items:center;gap:5px;cursor:pointer}
/* A quiet pill, not a boxed form control: the row already carries two checkboxes,
   and a third bordered control would make a settings table look like a form. */
.dcad-effort-select{
  font:inherit;font-size:11px;line-height:15px;
  color:var(--dsw-alias-label-secondary,#c6c9d0);
  background:rgba(174,179,187,.11);
  border:1px solid transparent;border-radius:999px;
  padding:1px 6px;cursor:pointer;max-width:180px;
}
.dcad-effort-select:hover:not(:disabled){border-color:var(--dsw-alias-label-dimmed,#777)}
.dcad-effort-select:focus-visible{
  outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px;
}
.dcad-effort-select:disabled{opacity:.55;cursor:default}
.dcad-model-meta{
  display:flex;align-items:center;gap:7px 12px;flex-wrap:wrap;
  color:var(--dsw-alias-label-tertiary,#999);font-size:11px;line-height:16px;
}
.dcad-model-meta .dcad-num{font-variant-numeric:tabular-nums}
.dcad-model-tools{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;min-width:0;padding-inline-start:22px}
.dcad-model-context{display:flex;align-items:center;flex-wrap:wrap;gap:5px;min-width:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dcad-model-tests{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px;min-width:0;margin-inline-start:auto}
.dcad-model-feedback{margin:0;padding-inline-start:22px;overflow-wrap:anywhere;font-size:12px;line-height:18px}
.dcad-model-page .dcad-model-batch{
  border-radius:9px;border:1px solid var(--dsw-alias-border-l2,#36373b);
  padding:10px 12px;font-size:12px;overflow-wrap:anywhere;
}
.dcad-model-batch details{width:100%;min-width:0}
.dcad-model-page .dcad-model-preview{width:430px;padding:20px;overflow-wrap:anywhere}
.dcad-model-preview .dcad-row{cursor:pointer;font-size:13px}
.dcad-model-preview input{accent-color:var(--dsw-alias-brand-primary,#5686fe)}
.dcad-model-preview-list{max-height:24vh;overflow:auto;list-style:none;padding:0;margin:0;font-size:12px}
.dcad-model-preview-list li{display:flex;gap:8px;justify-content:space-between;padding-block:4px}
.dcad-model-page .dcad-model-preview .dcad-account-name-actions{flex-wrap:wrap}
.dcad-model-page .dcad-model-preview .dcad-hint{margin:0}
.dcad-model-page .dcad-model-preview .dcad-account-name-form{gap:14px}
.dcad-model-page .dcad-model-result-time{color:var(--dsw-alias-label-secondary,#c6c9d0);font-size:11px}
.dcad-model-paging{display:flex;justify-content:center;align-items:center;gap:8px;flex-wrap:wrap}

/* ---- pills, key/value, messages --------------------------------------- */

/* Keep the technical details read-only. Recovery actions live in the summary
   and account sections above this table. */
.dcad-diag{
  display:flex;flex-direction:column;
  border:1px solid var(--dsw-alias-border-l2,#36373b);
  border-radius:10px;overflow:hidden;
  background:var(--dsw-alias-bg-layer-2,#232529);
}
.dcad-diag-row{display:flex;align-items:baseline;justify-content:space-between;gap:16px;padding:8px 12px}
.dcad-diag-row + .dcad-diag-row{border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24))}
.dcad-diag-label{flex:none;color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:18px}
.dcad-diag-value{
  min-width:0;color:var(--dsw-alias-label-primary,#e6e6e6);
  font-size:12px;line-height:18px;text-align:right;overflow-wrap:anywhere;
}
.dcad-diag-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.dcad-diag-bad{color:var(--dsw-alias-state-warn-primary,#e8b34b)}
.dcad-diag-hint{margin:10px 0 0;color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:18px}
.dcad-msg{font-size:12px;line-height:18px;margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.dcad-msg-error{color:var(--dsw-alias-state-error-primary,#e5534b)}
.dcad-msg-ok{color:var(--dsw-alias-state-success-primary,#3fb950)}
.dcad-msg-warn{color:var(--dsw-alias-state-warn-primary,#d29922)}
.dcad-pre{
  margin:0;padding:10px;border-radius:8px;
  background:var(--dsw-alias-bg-base,#121317);
  border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));
  font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
  font-size:11px;line-height:16px;white-space:pre-wrap;word-break:break-word;
  max-height:240px;overflow:auto;
}

/* ---- account pool -----------------------------------------------------
   A table of accounts, styled like the settings tables around it: one row per
   account, aligned columns, the preferred one shown first.
   Every row is the same height so the check-in buttons line up. */
.dcad-pool{display:flex;flex-direction:column;gap:12px;margin:0;padding:0 0 4px}
/* Rows carry their own labels: identity and credits first, then health,
   check-in and actions, matching WorkBuddy's account module. */
.dcad-pool-table{
  box-sizing:border-box;
  border:1px solid var(--dsw-alias-border-l2,#3a3d45);
  border-radius:12px;
  background:var(--dsw-alias-bg-layer-2,#24262c);
}
.dcad-pool-row{
  display:grid;
  grid-template-columns:minmax(100px,1fr) minmax(0,auto) minmax(160px,min-content);
  grid-template-areas:
    "account account credits"
    "probe   checkin actions";
  column-gap:12px;row-gap:8px;align-items:center;
  padding:10px 14px;
  border-top:1px solid var(--dsw-alias-border-l1,#2c2d31);
  font-size:13px;
}
.dcad-pool-row:first-of-type{border-top:0}
/* The serving row, findable at a glance: a left accent bar plus a faint tint.
   The bar is what distinguishes it in a long table — a 7% wash alone reads as
   an alternating-row stripe. */
.dcad-pool-row-current{
  background:color-mix(in srgb,var(--dsw-alias-brand-primary,#5686fe) 6%,transparent);
  box-shadow:inset 3px 0 0 var(--dsw-alias-brand-primary,#5686fe);
}
.dcad-pool-col-account{grid-area:account;min-width:0}
.dcad-pool-col-actions{grid-area:actions;justify-self:end;display:flex;flex-direction:column;align-items:flex-end;gap:6px}
/* Keep credential updates beside switch/remove without moving either action. */
.dcad-pool-col-actions:has(>.dcad-btn-xs){flex-direction:row;align-items:center;justify-content:flex-end;gap:8px}

.dcad-pool-sub{display:block;overflow-wrap:anywhere;max-width:100%;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#999)}
.dcad-pool-actions{display:flex;flex-wrap:nowrap;gap:8px;align-items:center}
.dcad-routing{display:flex;flex-direction:column;gap:3px;min-width:0;overflow-wrap:anywhere}
.dcad-pop .dcad-routing{margin-bottom:10px}
.dcad-routing p{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#b6b8be)}
.dcad-routing p.dcad-msg-warn{color:var(--dsw-alias-state-warn-primary,#d49937)}
.dcad-routing .dcad-details[open] > summary{margin-bottom:4px}
.dcad-chip-owner{max-width:7em;overflow:hidden;text-overflow:ellipsis}
.dcad-chip-low{color:var(--dsw-alias-state-warn-primary,#d49937)}
.dcad-btn-xs{
  box-sizing:border-box;appearance:none;font:inherit;font-size:12px;line-height:20px;font-weight:500;
  padding:3px 10px;border-radius:8px;cursor:pointer;white-space:nowrap;
  border:1px solid var(--dsw-alias-border-l2,#3a3d45);
  background:var(--dsw-alias-bg-layer-2,#232529);
  color:var(--dsw-alias-label-primary,#e6e6e6);
  transition:background .15s,border-color .15s,opacity .15s;
}
/* One height for the small button, whichever spelling is used. The base button
   sets min-height:32px, so "dcad-btn dcad-btn-xs" stood 6px taller than a plain
   dcad-btn-xs and a row mixing both looked misaligned. */
.dcad-btn-xs{min-height:26px}
.dcad-btn-xs:hover:not(:disabled){border-color:var(--dsw-alias-label-dimmed,#777)}
.dcad-btn-xs:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
.dcad-btn-xs:disabled{opacity:.5;cursor:default}

.dcad-tag{
  display:inline-flex;align-items:center;padding:1px 8px;border-radius:var(--dsw-radius-xl,20px);
  font-size:11px;line-height:16px;white-space:nowrap;
  border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.24));
  color:var(--dsw-alias-label-tertiary,#999);
}
.dcad-tag-ok{color:var(--dsw-alias-state-success-primary,#3fb950);border-color:currentColor}
.dcad-tag-warn{color:var(--dsw-alias-state-warn-primary,#d29922);border-color:currentColor}

/* Compact controls share the host's colors in either theme. */
.dcad-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dcad-search{flex:1 1 200px;min-width:140px}
.dcad-filter-group{display:inline-flex;gap:2px;padding:3px;border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:9px}
.dcad-filter{appearance:none;font:inherit;border:0;border-radius:6px;padding:3px 10px;cursor:pointer;background:transparent;color:var(--dsw-alias-label-secondary,#c6c9d0);transition:background .15s,color .15s}
.dcad-filter:hover:not([aria-pressed="true"]){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary,#e6e6e6)}
.dcad-filter[aria-pressed="true"]{background:var(--dsw-alias-label-primary,#e6e6e6);color:var(--dsw-alias-bg-layer-1,#17181b)}
.dcad-channels{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-self:flex-start;max-width:100%}
.dcad-channels .dcad-channel{padding:5px 14px;font-weight:500;overflow-wrap:anywhere}
.dcad-filter:focus-visible,.dcad-details > summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}
.dcad-sort{width:auto;min-width:min(110px,100%);max-width:100%;min-height:32px;font-family:inherit}
.dcad-catalog-meta{display:flex;align-items:center;gap:6px 14px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dcad-model-meta{color:var(--dsw-alias-label-secondary,#b6b8be)}
.dcad-model-off .dcad-model-controls,.dcad-model-off .dcad-effort{color:var(--dsw-alias-label-secondary,#b6b8be)}
.dcad-model-controls input:disabled,.dcad-effort-select:disabled,.dcad-model-off .dcad-model-flag{opacity:.75}
.dcad-save-feedback{display:flex;flex-direction:column;gap:4px;flex:1 1 180px;min-width:0;overflow-wrap:anywhere}
.dcad-save-status{font-size:12px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dcad-pool-feedback{grid-column:1 / -1;min-width:0;overflow-wrap:anywhere}
.dcad-empty{padding:24px 16px;display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center}
.dcad-details > summary{cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary,#c6c9d0);border-radius:4px}
.dcad-details[open] > summary{margin-bottom:12px}
/* A collapsed <details> still lays out its card padding, so a closed section
   renders as a tall empty box — the collapsed sections at the bottom of the
   account page read as blanks rather than as things you can open. The padding
   belongs to the content, so it is applied only while open. */
.dcad-card.dcad-details:not([open]){padding-block:10px}
.dcad-card.dcad-details[open]{padding-block:14px}
.dcad-details-body{display:flex;flex-direction:column;gap:12px;min-width:0}
.dcad-add-tools > summary{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dcad-form-field{display:flex;flex-direction:column;gap:5px;flex:1 1 180px;min-width:0;font-size:12px;color:var(--dsw-alias-label-secondary,#c6c9d0)}
.dcad-form-field .dcad-input{width:100%;min-width:0;flex:none}
.dcad-secret-field{display:flex;align-items:center;gap:6px}
.dcad-secret-field .dcad-input{flex:1;min-width:0}
.dcad-form{display:flex;flex-direction:column;gap:12px}
.dcad-form .dcad-fields{align-items:flex-start}
.dcad-danger{color:var(--dsw-alias-state-error-primary,#ef4444)}
.dcad-pool-row:first-child{border-radius:11px 11px 0 0}
.dcad-pool-row:last-child{border-radius:0 0 11px 11px}
.dcad-pool-row:only-child{border-radius:11px}
.dcad-current-tag{display:inline-flex;font-size:11px;font-weight:500;color:var(--dsw-alias-brand-primary,#5686fe)}
/* Activity and diagnostics share the same heading and actions. */
.dcad-diagnostics,.dcad-activity{gap:12px;overflow-wrap:anywhere}
.dcad-diagnostics .dcad-hint,.dcad-activity .dcad-hint{color:var(--dsw-alias-label-secondary,#b6b8be)}
.dcad-diagnostics .dcad-danger{color:var(--dsw-alias-state-error-primary,#ef4444)}
.dcad-diag-actions .dcad-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding-inline:11px}
.dcad-diag-icon{width:16px;height:16px;flex:none;color:var(--dsw-alias-label-secondary,#b6b8be)}
.dcad-diag-actions .dcad-diag-icon{width:14px;height:14px;color:inherit}
.dcad-diag-icon[data-tone="ok"]{color:var(--dsw-alias-state-success-primary,#3fb950)}
.dcad-diag-icon[data-tone="warn"]{color:var(--dsw-alias-state-warn-primary,#e8b34b)}
.dcad-diagnostic-summary,.dcad-diag-files{gap:0;padding:0}
.dcad-diagnostic-summary:lang(en){--dcad-reading-title:160px}
.dcad-reading{
  display:grid;align-items:center;grid-template-columns:16px var(--dcad-reading-title,126px) minmax(0,1fr) auto;
  grid-template-areas:"icon title value action";gap:4px 10px;padding:11px 16px;min-height:46px;
}
.dcad-reading+.dcad-reading,.dcad-diag-files details+details{border-top:1px solid var(--dsw-alias-border-l1,#2c2d31)}
.dcad-reading>.dcad-diag-icon{grid-area:icon}
.dcad-reading>strong{grid-area:title;font-weight:500}
.dcad-reading-value{grid-area:value;min-width:0}
.dcad-reading>.dcad-btn{grid-area:action;justify-self:end}
.dcad-diag-heading{display:flex;align-items:center;gap:10px;font-size:13px;font-weight:500;line-height:20px;margin:0}
.dcad-diag-history,.dcad-diagnostic-recovery{gap:10px;padding-block:12px}
.dcad-diag-history-body{display:flex;flex-direction:column;gap:8px;min-width:0;padding-inline-start:26px}
.dcad-diag-history-body .dcad-msg-warn{border-inline-start:2px solid currentColor;padding-inline-start:10px}
.dcad-diag-files details{min-width:0;padding-inline:16px}
.dcad-diag-files details[open]{padding-bottom:14px}
.dcad-diag-files summary{
  display:flex;align-items:center;gap:10px;min-height:43px;list-style:none;
  font-size:13px;color:var(--dsw-alias-label-primary,#e6e6e6);
}
.dcad-diag-files summary::-webkit-details-marker{display:none}
.dcad-diag-files summary::after{
  content:"";width:6px;height:6px;flex:none;margin-inline-start:auto;margin-inline-end:4px;
  border:solid var(--dsw-alias-label-tertiary,#999);border-width:0 1.5px 1.5px 0;transform:rotate(-45deg);
}
.dcad-diag-files summary:hover{color:var(--dsw-alias-brand-primary,#5686fe)}
.dcad-diag-files details[open]>summary{margin-bottom:0}
.dcad-diag-files details[open]>summary::after{transform:rotate(45deg)}
.dcad-diag-files .dcad-hint{margin:0 0 8px}
.dcad-diag-files .dcad-diag-label{max-width:45%;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,#b6b8be)}
.dcad-summary-item{border:1px solid var(--dsw-alias-border-l2,#36373b);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:5px;min-width:0}
.dcad-summary-item strong{font-size:13px;font-weight:500}
.dcad-summary-item p{overflow-wrap:anywhere}
.dcad-section-error{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dcad-section-error .dcad-msg{flex:1;min-width:0}
/* At desktop widths the balance can share the space above check-in and
   actions. Reserve the same room for switching with or without a third action. */
@container dcad-settings (min-width:520px){
  .dcad-pool-row{
    grid-template-columns:minmax(100px,1fr) minmax(84px,auto) minmax(180px,min-content);
    grid-template-areas:"account credits credits" "probe checkin actions";
  }
  .dcad-pool-row:lang(en){grid-template-columns:minmax(100px,1fr) minmax(84px,auto) minmax(238px,min-content)}
  .dcad-pool-row .dcad-pool-probe-cell{justify-self:end}
  .dcad-pool-credits-row .dcad-tag-row{order:-1}
}
@container dcad-settings (max-width:640px){
  .dcad-reading{
    grid-template-columns:16px minmax(0,1fr) auto;
    grid-template-areas:"icon title action" ". value action";row-gap:2px;
  }
  .dcad-brand{gap:12px}
  .dcad-brand-main{gap:12px}
  .dcad-brand-icon{width:58px;height:58px;border-radius:13px}
  .dcad-brand-title{font-size:18px}
  .dcad-model-head{align-items:flex-start;gap:8px}
  .dcad-model-controls{flex:none;margin-inline-start:0;flex-wrap:wrap;gap:6px}
  .dcad-toolbar .dcad-search{flex-basis:100%}
  .dcad-model-actions{gap:8px}
  .dcad-model-actions-buttons{margin-inline-start:auto}
  .dcad-model-meta{gap:4px 10px}
  .dcad-pool-row{
    column-gap:8px;padding:9px 12px;
  }
}

@container dcad-settings (max-width:500px){
  .dcad-tab{padding-inline:8px}
  .dcad-tab-content{gap:6px}
  .dcad-tab-icon{width:16px;height:16px}
}
@container dcad-settings (max-width:450px){
  .dcad-tabs:lang(en){display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}
  .dcad-tab:lang(en){white-space:normal;overflow-wrap:anywhere}
}
@container dcad-settings (max-width:420px){
  .dcad-pool-toolbar:has(>button:nth-of-type(3)){grid-template-columns:repeat(3,minmax(0,1fr));align-items:stretch}
  .dcad-pool-toolbar:has(>button:nth-of-type(3))>button:nth-of-type(n){min-width:0;overflow-wrap:anywhere;padding-inline:4px}
  .dcad-reading,.dcad-diag-history,.dcad-diagnostic-recovery,.dcad-diag-files details{padding-inline:12px}
  .dcad-reading{grid-template-areas:"icon title action" ". value value";column-gap:8px}
  .dcad-diag-actions{width:100%}
  .dcad-diag-actions .dcad-btn{flex:auto;white-space:normal;padding-inline:8px}
  .dcad-diag-history-body{padding-inline-start:0}
  .dcad-diag-files .dcad-diag-label{max-width:none}
  .dcad-brand{flex-wrap:wrap;gap:8px}
  .dcad-brand-main{flex:1 1 auto}
  .dcad-brand-actions{margin-inline-start:auto}
  .dcad-brand-title{font-size:18px}
  .dcad-brand-subtitle{display:none}
  .dcad-brand-icon{width:42px;height:42px;border-radius:10px}
  .dcad-diag-row{flex-direction:column;gap:4px;align-items:stretch}
  .dcad-diag-label{overflow-wrap:anywhere}
  .dcad-diag-value{text-align:start}
  /* Let the action pair move together when check-in needs the full line. */
  .dcad-pool-row{display:flex;flex-wrap:wrap}
  .dcad-pool-col-account,.dcad-pool-probe,.dcad-pool-credits-row,.dcad-pool-feedback{flex-basis:100%}
  .dcad-pool-account-row{gap:4px 8px}
  .dcad-pool-account-name{white-space:normal;overflow-wrap:anywhere}
  .dcad-pool-credits-row{justify-content:flex-start;text-align:start;overflow-wrap:anywhere}
  .dcad-pool-credits-row .dcad-tag-row{justify-content:flex-start;flex-wrap:wrap}
  .dcad-pool-col-actions{margin-inline-start:auto;max-width:100%;flex-wrap:wrap}
  .dcad-pool-modebar-row{gap:6px}
  .dcad-model-name{white-space:normal;flex-wrap:wrap;overflow-wrap:anywhere}
  .dcad-model-details,.dcad-model-tools,.dcad-model-feedback{padding-inline-start:0}
  .dcad-model-actions-buttons{width:100%}
  .dcad-form-field{max-width:100%}
}
@container dcad-settings (max-width:360px){
  .dcad-brand-main,.dcad-brand-actions{gap:8px}
  .dcad-channels .dcad-channel{padding-inline:6px}
  .dcad-auth-methods:lang(zh) .dcad-btn-xs[aria-pressed]{min-width:0;padding-inline:6px}
  .dcad-tab{padding-inline:5px;font-size:12px}
  .dcad-tab-content{gap:4px}
  .dcad-tab-icon{width:14px;height:14px}
}
@container dcad-settings (max-width:300px){
  .dcad-tabs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}
  .dcad-tab{white-space:normal;overflow-wrap:anywhere}
}
.dcad-credit-status{display:block;flex-basis:100%;font-size:11px;line-height:16px;color:var(--dsw-alias-state-warn-primary,#d49937)}
.dcad-pop-notice{margin:6px 0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-warn-primary,#d49937)}
/* The balance is the one number on the row, but at 16px it outranked the
   account name it belongs to and the two read as parallel headings. The
   reference keeps it at the row's own size and leans on weight alone; matching
   that puts the name back in front, which is what the row is about. */
.dcad-account-credits{font-size:14px;font-weight:600;line-height:20px}
.dcad-account-error{max-width:100%;font-size:12px}
.dcad-account-error > summary{color:var(--dsw-alias-state-error-primary,#ef4444)}
.dcad-account-error p{margin:6px 0 0;padding:8px 10px;border-inline-start:2px solid currentColor;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,#b6b8be)}
.dcad-capability-filters{display:flex;align-items:center;gap:8px 14px;flex-wrap:wrap;font-size:12px}
.dcad-capability-filters label{cursor:pointer;min-height:28px}
.dcad-pop-dot-warn{background:var(--dsw-alias-state-warn-primary,#d49937)}

.dcad-feature-stack{display:flex;flex-direction:column;gap:12px;min-width:0;padding-top:12px}
.dcad-subtitle{font-size:13px;font-weight:600;margin:0}
.dcad-health{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-secondary,#b6b8be)}
.dcad-health-bad{color:var(--dsw-alias-state-warn-primary,#d49937)}

/* Local activity history */
.dcad-activity-filters{display:flex;align-items:center;flex-wrap:wrap;gap:8px 16px}
.dcad-activity-filters label{display:flex;align-items:center;gap:8px;font-size:12px}
.dcad-activity-filters .dcad-input{width:auto;min-height:30px;font-family:inherit;cursor:pointer}
.dcad-activity-count{margin-inline-start:auto;font-variant-numeric:tabular-nums}
.dcad-activity-list{display:block;max-height:560px;overflow:auto;padding:0;scroll-padding-top:34px}
.dcad-activity-list:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}
.dcad-activity-list h3{
  position:sticky;top:0;z-index:1;margin:0;padding:7px 16px;font-size:12px;font-weight:500;line-height:18px;
  color:var(--dsw-alias-label-secondary,#b6b8be);
  border-bottom:1px solid var(--dsw-alias-border-l1,#2c2d31);
}
.dcad-activity-list ol{margin:0;padding:0;list-style:none}
.dcad-activity-item{
  display:grid;grid-template-columns:64px 78px minmax(0,1fr) auto;grid-template-areas:"time result body action";
  align-items:center;gap:4px 12px;padding:10px 16px;min-height:46px;
}
.dcad-activity-item:lang(en){grid-template-columns:64px 94px minmax(0,1fr) auto}
.dcad-activity-item+.dcad-activity-item,.dcad-activity-list section+section{border-top:1px solid var(--dsw-alias-border-l1,#2c2d31)}
.dcad-activity-time{grid-area:time;font-size:12px;color:var(--dsw-alias-label-secondary,#b6b8be);font-variant-numeric:tabular-nums}
.dcad-activity-result{grid-area:result;display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:500}
.dcad-activity-result[data-status="success"]{--dcad-outcome:var(--dsw-alias-state-success-primary,#3fb950)}
.dcad-activity-result[data-status="warning"]{--dcad-outcome:var(--dsw-alias-state-warn-primary,#e8b34b)}
.dcad-activity-result[data-status="error"]{--dcad-outcome:var(--dsw-alias-state-error-primary,#ef4444)}
.dcad-activity-result .dcad-diag-icon{color:var(--dcad-outcome)}
.dcad-activity-body{grid-area:body;min-width:0}
.dcad-activity-body strong{font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary,#e6e6e6)}
.dcad-activity-body .dcad-hint{margin-top:2px}
.dcad-activity-item>.dcad-btn{grid-area:action;justify-self:end}
.dcad-activity-body summary{display:flex;align-items:center;gap:8px;list-style:none;max-width:100%;width:fit-content}
.dcad-activity-body summary::-webkit-details-marker{display:none}
.dcad-activity-body summary span{white-space:nowrap}
.dcad-activity-body summary:hover span{text-decoration:underline}
.dcad-activity-body summary::after{
  content:"";flex:none;width:5px;height:5px;border:solid currentColor;border-width:0 1.5px 1.5px 0;
  transform:rotate(45deg);margin:-3px 3px 0 0;
}
.dcad-activity-body details[open]>summary{margin-bottom:4px}
.dcad-activity-body details[open]>summary::after{transform:rotate(225deg);margin-top:3px}
.dcad-activity-times{display:flex;flex-wrap:wrap;gap:2px 12px;font-variant-numeric:tabular-nums}
@container dcad-settings (max-width:640px){
  .dcad-activity-list h3,.dcad-activity-item{padding-inline:12px}
  .dcad-activity-item{column-gap:8px}
  .dcad-activity-filters{column-gap:12px}
}
/* The desktop settings column ranges from 559px to 564px as its scrollbar toggles. */
@container dcad-settings (max-width:512px){
  .dcad-activity-item,.dcad-activity-item:lang(en){
    grid-template-columns:auto minmax(0,1fr) auto;grid-template-areas:"time result action" "body body body";
  }
  .dcad-activity-filters{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 12px}
  .dcad-activity-filters label{flex-direction:column;align-items:stretch;gap:4px}
  .dcad-activity-filters .dcad-input{width:100%;min-width:0}
  .dcad-activity-filters .dcad-btn{justify-self:start}
  .dcad-activity-count{grid-column:2;text-align:end}
}
@container dcad-settings (max-width:340px){
  .dcad-activity-item:lang(en){grid-template-areas:"time result result" "body body body" "action action action"}
}

@media(prefers-reduced-motion:reduce){
  .dcad-page *,.dcad-pop *{animation:none!important;transition:none!important}
}

/* ---- composer pill ----------------------------------------------------
   Plain composer text, no border or fill at rest: this row is a strip of
   compact controls and a boxed pill among them reads as a form field. The
   padding is only the click target, revealed by hover. */
/* position:relative is load-bearing, not cosmetic: the popover is absolute, and
   without a positioned owner here it anchors to the nearest positioned ancestor
   — the composer card — so it appeared at the card's far-left edge rather than
   above the trigger the user just clicked. */
.dcad-chip{position:relative;display:inline-flex;align-items:center;min-width:0}
.dcad-chip-trigger{
  appearance:none;display:inline-flex;align-items:center;align-self:stretch;gap:5px;
  padding:2px 6px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;
  font-family:inherit;font-size:12px;line-height:18px;
  color:var(--dsw-alias-label-tertiary,#999);
  white-space:nowrap;cursor:pointer;font-variant-numeric:tabular-nums;
}
.dcad-chip-trigger:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.dcad-chip-trigger:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:1px}
.dcad-chip-trigger-on{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary,#e6e6e6)}
.dcad-chip-mark{opacity:.75;font-size:11px}
.dcad-migration{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.dcad-migration-error{font-size:12px;color:var(--dsw-alias-state-error-primary,#e5534b);overflow-wrap:anywhere}
/* Anchored to .dcad-chip. Right-aligned rather than left so a trigger sitting at
   the right edge of the composer does not push the panel off-screen. */
.dcad-pop{
  position:absolute;bottom:calc(100% + 8px);right:0;z-index:20;
  box-sizing:border-box;width:360px;max-width:calc(100vw - 32px);max-height:min(480px,70vh);overflow:auto;
  padding:16px;border-radius:12px;
  border:1px solid var(--dsw-alias-border-l2,#36373b);
  background:var(--dsw-alias-bg-overlay,#26282e);
  box-shadow:0 12px 36px rgba(0,0,0,.22),0 2px 8px rgba(0,0,0,.12);
  display:flex;flex-direction:column;gap:0;
  font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary,#e6e6e6);
}
.dcad-pop-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:12px}
.dcad-pop-title{
  margin:0;min-width:0;font-size:16px;line-height:22px;font-weight:600;
  color:var(--dsw-alias-label-primary,#e6e6e6);
}
.dcad-pop-actions{display:flex;align-items:center;gap:8px;margin-inline-start:auto;flex:none}
.dcad-pop-refresh,.dcad-pop-settings{
  appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;
  min-height:28px;padding:4px;border:0;border-radius:6px;background:transparent;
  color:var(--dsw-alias-label-secondary,#b6b8be);
  font:inherit;font-size:12px;line-height:20px;white-space:nowrap;cursor:pointer;
  transition:background-color .12s ease,color .12s ease;
}
.dcad-pop-refresh:hover:not(:disabled),.dcad-pop-settings:hover{
  background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.10));
  color:var(--dsw-alias-label-primary,#e6e6e6);
}
.dcad-pop-refresh:focus-visible,.dcad-pop-settings:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:2px}
.dcad-pop-refresh:disabled{cursor:default;opacity:.6}
.dcad-pop-refresh-icon,.dcad-pop-settings-icon{flex:none;width:14px;height:14px}
.dcad-pop-refresh-icon-spin{animation:dcad-spin .9s linear infinite}
@keyframes dcad-spin{to{transform:rotate(360deg)}}
.dcad-pop-settings{color:var(--dsw-alias-label-primary,#e6e6e6)}
/* A real table so every balance lands in one right-aligned column. */
.dcad-pop-table{width:100%;table-layout:fixed;border-collapse:collapse;font-size:13px;line-height:20px}
.dcad-pop-table thead th{
  padding:0 0 6px;font-weight:500;text-align:left;font-size:12px;line-height:18px;
  color:var(--dsw-alias-label-secondary,#b6b8be);
  border-bottom:1px solid var(--dsw-alias-border-l1,#2c2d31);
}
.dcad-pop-table thead th.dcad-pop-num{text-align:right}
.dcad-pop-table tbody td{padding:10px 0;vertical-align:top}
.dcad-pop-num{width:43%;text-align:right;font-variant-numeric:tabular-nums}
.dcad-pop-balance-note{font-size:12px;color:var(--dsw-alias-label-secondary,#b6b8be)}
.dcad-pop-balance{display:block;font-size:14px;line-height:20px;font-weight:400;overflow-wrap:anywhere}
/* The row body is a button so switching accounts is one click, but it must read
   as a row: no border, no fill at rest, the whole cell as the target. */
.dcad-pop-switch{
  appearance:none;display:flex;align-items:flex-start;gap:8px;width:100%;box-sizing:border-box;
  /* Negative inline margin so the hover fill reaches the panel's edge while the
     text stays aligned with the header above it — the padding does the inset. */
  padding:0 6px;margin-inline-start:-6px;
  border:0;border-radius:6px;background:transparent;font:inherit;text-align:left;
  color:var(--dsw-alias-label-primary,#e6e6e6);cursor:pointer;min-width:0;
  transition:background-color .12s ease;
}
/* Hover belongs to the SWITCH, not the row: the credits cell is not clickable, so
   lighting it up would promise an action it cannot perform. */
.dcad-pop-switch:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.dcad-pop-switch:active:not(:disabled){background:var(--dsw-alias-interactive-bg-pressed,rgba(127,127,127,.20))}
/* Keyboard gets the same affordance as the pointer, plus an outline: tabbing to a
   row must show which one is about to be switched. */
.dcad-pop-switch:focus-visible{
  outline:2px solid var(--dsw-alias-brand-primary,#5686fe);outline-offset:-1px;
  background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));
}
.dcad-pop-switch:disabled{cursor:default}
/* The serving row is already in use, so it is the one row that must NOT look
   clickable: it keeps the underline-free quiet treatment. */
.dcad-pop-row-current .dcad-pop-name{font-weight:600}
.dcad-pop-dot{flex:none;width:6px;height:6px;border-radius:50%;margin-top:7px}
.dcad-pop-dot-ok{background:var(--dsw-alias-state-success-primary,#22a06b)}
.dcad-pop-dot-idle{background:var(--dsw-alias-label-tertiary,#999)}
.dcad-pop-dot-bad{background:var(--dsw-alias-state-error-primary,#ef4444)}
.dcad-pop-who{display:flex;flex-direction:column;min-width:0}
.dcad-pop-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
/* Keep state details under the name so long reasons can wrap independently. */
.dcad-pop-mark{display:flex;flex-direction:column;gap:2px;margin-top:2px;font-size:11px;line-height:16px}
.dcad-pop-mark-current{color:var(--dsw-alias-state-success-primary,#22a06b)}
.dcad-pop-mark-reason{color:var(--dsw-alias-state-warn-primary,#f59e0b);min-width:0;overflow-wrap:anywhere}
/* Keep the expiry detail below the balance, allowing it to wrap on a narrow panel. */
.dcad-pop-soon{
  display:block;margin-top:2px;overflow-wrap:anywhere;
  font-size:11px;line-height:16px;font-weight:400;
  color:var(--dsw-alias-state-warn-primary,#f59e0b);
}
.dcad-pop-empty{margin:0;padding:6px 0;color:var(--dsw-alias-label-secondary,#b6b8be);font-size:13px;line-height:20px}
.dcad-pop-meta{display:flex;flex-wrap:wrap;gap:0 5px;margin:8px 0 0;color:var(--dsw-alias-label-secondary,#b6b8be);font-size:11px;line-height:16px}
.dcad-pop-meta time::before{content:'·';margin-inline-end:5px}
.dcad-pop .dcad-pop-notice{margin:0 0 8px}
@media(max-width:480px){
  .dcad-pop{padding:14px}
  .dcad-pop-head{margin-bottom:10px}
}
`;
        /**
         * The state every tab needs before it can show anything.
         *
         * Without this, a tab rendered while the first fetch is still in flight
         * shows an empty page with no hint that data is on its way — and a failed
         * fetch looked identical to an account with no data.
         */
        function Pending({ error, onRetry }) {
            if (error) {
                return h('div', { className: 'dcad-card' }, h('p', { className: 'dcad-msg dcad-msg-error' }, `${t('common.retryHint')}（${error}）`), h('div', { className: 'dcad-row' }, h('button', { type: 'button', className: 'dcad-btn', onClick: onRetry }, t('common.retry'))));
            }
            return h('div', { className: 'dcad-card' }, h('p', { className: 'dcad-hint' }, t('common.loading')));
        }
        /** Share only known diagnostic fields. Error strings and labels can contain secrets or paths. */
        function safeLastFailure(failure) {
            if (!failure || !Number.isSafeInteger(failure.at) || failure.at < 0 || failure.at > 8640000000000000)
                return null;
            return {
                at: failure.at,
                reason: ['credentials', 'network', 'rate_limited', 'insufficient', 'gateway', 'model_disabled'].includes(failure.reason) ? failure.reason : 'unknown',
                phase: ['before_output', 'partial', 'credentials'].includes(failure.phase) ? failure.phase : null,
            };
        }
        function activityIssue(failure) {
            const issue = safeLastFailure(failure);
            if (!issue)
                return null;
            const action = typeof failure.action === 'string' && STRINGS['activity.action.' + failure.action] ? failure.action : null;
            return { ...issue, action };
        }
        function diagnosticReport(status, account, source = status?.credential?.source) {
            const catalog = status?.catalog;
            const credential = status?.credential;
            const credentialSources = ['env', 'file', 'codearts'];
            return {
                provider: PROVIDER_ID,
                pluginVersion: PACKAGE_VERSION,
                lastFailure: safeLastFailure(status?.lastFailure),
                catalog: {
                    source: ['gateway', 'cache', 'fallback'].includes(catalog?.source) ? catalog.source : null,
                    count: Number.isInteger(catalog?.models) ? catalog.models : null,
                    refreshedAt: Number.isFinite(catalog?.refreshedAt) ? catalog.refreshedAt : null,
                    hasError: Boolean(catalog?.error),
                },
                credential: {
                    configured: credential?.configured === true,
                    source: credentialSources.includes(source) ? source : null,
                    savedAkSet: Boolean(credential?.savedAk),
                    savedSkSet: Boolean(credential?.savedSk),
                    hasError: Boolean(credential?.error),
                },
                registration: { configSchema: status?.registration?.configSchema === true },
                account: account ? {
                    ok: account.ok === true,
                    stage: ['credentials', 'gateway'].includes(account.stage) ? account.stage : null,
                    creditAvailable: !account.creditStale && Number.isFinite(account.credit?.remain),
                    health: ['available', 'network', 'gateway', 'credentials', 'insufficient', 'rate_limited'].includes(account.health?.state)
                        ? account.health.state : 'unknown',
                    stale: Boolean(account.stale || account.creditStale),
                } : null,
            };
        }
        function catalogSourceLabel(source) {
            if (source === 'gateway')
                return t('models.sourceGateway');
            if (source === 'cache')
                return t('models.sourceCache');
            if (source === 'fallback')
                return t('models.sourceFallback');
            return '—';
        }
        /** A small labelled value row. */
        function KV({ name, children }) {
            return h(React.Fragment, null, h('span', { className: 'dcad-diag-label' }, name), h('span', { className: 'dcad-diag-value' }, children));
        }
        /**
         * Add one account, import many, and export the pool.
         *
         * Import takes pasted text rather than a file picker: the browser can read
         * a dropped file, but a paste works for every source a user actually has
         * (the console's CSV contents, a chat message with a key in it, another
         * install's export).
         */
        /**
         * Add accounts.
         *
         * Two paths, both in the reference's shape: a pair typed by hand (this
         * plugin's own route has an AK/SK form, which WorkBuddy does not need
         * because it signs in), and a FILE IMPORT that opens the system picker
         * directly — no ceremony dialog in front of a dialog the OS is about to show
         * anyway. The confirmation appears after the file is read, which is the step
         * that actually needs the user's attention.
         *
         * Export downloads a JSON file rather than copying to the clipboard: the
         * card runs inside the settings panel, where `a[download]` on a same-origin
         * Blob is the reliable way out, and a file is what a user expects when the
         * button says 导出.
         */
        function AccountToolsBar({ expanded, setExpanded, disabled, children }) {
            return h('div', { className: 'dcad-account-tools-bar' }, h('button', {
                type: 'button', className: 'dcad-btn', disabled,
                'aria-expanded': expanded, 'aria-controls': 'dcad-add-account',
                onClick: () => setExpanded((current) => !current),
            }, t('pool.addTitle')), children);
        }
        function AccountEntry({ expanded, setExpanded, disabled, title, alternate, alternateSelected, onSelect, extra, recoveryHeader, children }) {
            return h(recoveryHeader ? 'div' : 'details', recoveryHeader ? { className: 'dcad-start' } : {
                id: 'dcad-add-account', className: 'dcad-card dcad-details dcad-add-tools',
                open: expanded, onToggle: event => setExpanded(event.currentTarget.open),
            }, recoveryHeader || h('summary', null, t('pool.addTitle')), title ? h('h2', { className: 'dcad-start-title' }, title) : null, recoveryHeader ? null : h('div', { className: 'dcad-auth-methods', role: 'group', 'aria-label': t('pool.addTitle') }, h('button', { type: 'button', className: 'dcad-btn-xs', disabled,
                'aria-pressed': !alternateSelected, onClick: () => onSelect(false) }, t('auth.browser')), h('button', { type: 'button', className: 'dcad-btn-xs', disabled,
                'aria-pressed': alternateSelected, onClick: () => onSelect(true) }, alternate), extra), children);
        }
        // Both providers use the same Huawei Cloud browser flow controls. Login
        // sessions and their cancellation remain owned by the respective provider.
        function BrowserAuthorization({ prefix = 'dcad-', hint, browserAuth, actionBusy, startBrowser, cancelBrowser }) {
            return h('div', { className: 'dcad-auth-pending' }, h('div', { className: 'dcad-auth-copy' }, h('p', { className: 'dcad-hint' }, hint), h('p', { className: 'dcad-hint' }, t('auth.safety'))), browserAuth.stage !== 'idle' ? h('p', { className: 'dcad-hint', role: 'status', 'aria-live': 'polite' }, browserAuth.error || t(`auth.${browserAuth.stage}`)) : null, browserAuth.blocked && browserAuth.url ? h('p', { className: 'dcad-hint' }, t('auth.blocked')) : null, browserAuth.url ? h('a', { className: 'dcad-link', href: browserAuth.url, target: '_blank', rel: 'noopener noreferrer' }, t('auth.reopen')) : null, ['opening', 'waiting_browser', 'exchanging'].includes(browserAuth.stage)
                ? h('button', { type: 'button', className: 'dcad-btn', onClick: cancelBrowser }, t('auth.cancel'))
                : h('div', { className: 'dcad-auth-actions' }, h('button', { type: 'button', className: 'dcad-btn dcad-btn-primary', disabled: actionBusy, 'aria-describedby': prefix + 'auth-switch-hint', onClick: startBrowser }, t('auth.open'))), h('details', { className: 'dcad-details dcad-auth-more', open: browserAuth.stage === 'waiting_browser' || undefined }, h('summary', null, t('start.other')), h('p', { id: prefix + 'auth-switch-hint', className: 'dcad-hint' }, t(browserAuth.stage === 'waiting_browser' ? 'auth.switchPendingHint' : 'auth.switchAccountHint')), h('a', { className: 'dcad-link', href: 'https://auth.huaweicloud.com/authui/login.html?locale=zh-cn&service=https%3A%2F%2Fwww.huaweicloud.com%2F#/login', target: '_blank', rel: 'noopener noreferrer' }, t('auth.openSignIn'))));
        }
        // The form owns the draft. Only the visibility toggle is local to this field.
        function SecretField({ id, label, expanded = true, disabled, ...input }) {
            const [showSecret, setShowSecret] = useState(false);
            useEffect(() => {
                if (disabled || !expanded)
                    setShowSecret(false);
            }, [disabled, expanded]);
            const toggle = t(showSecret ? 'pool.hideSecret' : 'pool.showSecret');
            return h('div', { className: 'dcad-form-field' }, h('label', { htmlFor: id }, label), h('span', { className: 'dcad-secret-field' }, h('input', {
                ...input, id, className: 'dcad-input', type: showSecret ? 'text' : 'password',
                'aria-label': label, disabled, spellCheck: false, autoCapitalize: 'none',
            }), h('button', {
                type: 'button', className: 'dcad-btn-xs', 'aria-controls': id,
                'aria-pressed': showSecret, 'aria-label': toggle, disabled,
                onClick: () => setShowSecret(current => !current),
            }, toggle)));
        }
        function AccountCredentialForm({ title, safety, helpTitle, help, onSubmit, submitLabel, canSubmit, disabled, onCancel, children }) {
            return h('form', { className: 'dcad-form', onSubmit, autoComplete: 'off' }, title ? h('h2', { className: 'dcad-start-title' }, title) : null, children, h('p', { className: 'dcad-hint' }, safety), h('div', { className: 'dcad-pool-actions-group' }, h('button', { type: 'submit', className: 'dcad-btn dcad-btn-primary', disabled: !canSubmit }, submitLabel), onCancel ? h('button', { type: 'button', className: 'dcad-btn', disabled, onClick: onCancel }, t('pool.cancel')) : null), h('details', { className: 'dcad-details' }, h('summary', null, helpTitle), h('p', { className: 'dcad-hint' }, help)));
        }
        /** Share native focus containment and restoration across all confirmation dialogs. */
        function useModalDialog(restore, select) {
            const dialog = useRef(null);
            useEffect(() => {
                const element = dialog.current;
                if (!element)
                    return;
                const previous = restore?.current ?? document.activeElement;
                element.showModal();
                select?.current?.select();
                return () => {
                    if (element.open)
                        element.close();
                    if (previous?.isConnected)
                        previous.focus();
                };
            }, []);
            return dialog;
        }
        function ImportConfirmation({ preview, error, busy, disabled, trigger, cancel, confirm }) {
            const dialog = useModalDialog(trigger);
            const titleId = React.useId();
            const description = React.useId();
            const count = String(preview.accounts.length);
            return h('dialog', {
                ref: dialog, className: 'dcad-account-name-dialog', 'aria-modal': true, 'aria-busy': busy,
                'aria-labelledby': titleId, 'aria-describedby': description,
                onKeyDown: event => { if (event.key === 'Escape')
                    event.stopPropagation(); },
                onCancel: event => { event.preventDefault(); event.stopPropagation(); cancel(); },
            }, h('div', { className: 'dcad-transfer-dialog' }, h('h3', { className: 'dcad-account-name-title', id: titleId }, t('pool.import')), h('p', { className: 'dcad-hint', id: description }, t('pool.previewTotal').replace('{count}', count)), h('ul', { className: 'dcad-transfer-list' }, ...preview.accounts.map(entry => h('li', { key: entry.index }, entry.label ?? entry.akMasked ?? `#${entry.index + 1}`, entry.verificationPending || entry.existing
                ? h('span', { className: 'dcad-hint' }, t(entry.verificationPending ? 'pool.previewPending' : 'pool.previewMatch')) : null))), preview.skipped > 0 ? h('p', { className: 'dcad-msg dcad-msg-warn' }, t('pool.previewSkipped').replace('{count}', String(preview.skipped))) : null, preview.accounts.some(entry => entry.verificationPending)
                ? h('p', { className: 'dcad-hint' }, t('pool.previewRenewal')) : null, error ? h('p', { className: 'dcad-msg dcad-msg-error', role: 'alert' }, error) : null, h('div', { className: 'dcad-account-name-actions' }, h('button', { type: 'button', className: 'dcad-btn', autoFocus: true, disabled: busy, onClick: cancel }, t('pool.cancel')), h('button', { type: 'button', className: 'dcad-btn dcad-btn-primary', disabled, onClick: confirm }, busy ? t('pool.importing') : t('pool.importConfirm').replace('{count}', count)))));
        }
        function AccountTools({ onChanged, onResult, hasAccounts, updateTarget, onExport, exportBusy, disabled, external, onDismiss = null }) {
            const recovery = Boolean(onDismiss);
            const prefix = recovery ? 'dcad-recover-' : 'dcad-';
            const [expanded, setExpanded] = useState(false);
            useEffect(() => {
                if (hasAccounts !== null)
                    setExpanded(!hasAccounts && !external);
            }, [hasAccounts, external]);
            const [authMode, setAuthMode] = useState(recovery && updateTarget?.authType !== 'browser' ? 'keys' : 'browser');
            const [browserAuth, setBrowserAuth] = useState({ stage: 'idle', url: '', error: '', blocked: false });
            const browserFlow = useRef({ generation: 0, sessionId: '', starting: false, disposed: false, polling: false, timer: null, request: null });
            const browserCallbacks = useRef({ onChanged, onResult });
            browserCallbacks.current = { onChanged, onResult };
            const stopBrowserPoll = () => {
                const flow = browserFlow.current;
                if (flow.timer !== null)
                    clearInterval(flow.timer);
                flow.timer = null;
                flow.request?.abort();
                flow.request = null;
                flow.polling = false;
            };
            useEffect(() => {
                const flow = browserFlow.current;
                flow.disposed = false;
                return () => {
                    flow.disposed = true;
                    flow.generation += 1;
                    stopBrowserPoll();
                    const sessionId = flow.sessionId;
                    flow.sessionId = '';
                    flow.starting = false;
                    if (sessionId)
                        void postRoute('/auth/browser/cancel', { sessionId }).catch(() => { });
                };
            }, []);
            const cancelBrowser = async () => {
                const flow = browserFlow.current;
                flow.generation += 1;
                flow.starting = false;
                const sessionId = flow.sessionId;
                flow.sessionId = '';
                stopBrowserPoll();
                setBusy(null);
                setBrowserAuth({ stage: 'cancelled', url: '', error: '', blocked: false });
                if (sessionId) {
                    try {
                        await postRoute('/auth/browser/cancel', { sessionId });
                    }
                    catch { /* The Host deadline still releases a session if its cancel request fails. */ }
                }
            };
            const startBrowser = async () => {
                const flow = browserFlow.current;
                if (flow.disposed || flow.starting || flow.sessionId || disabled === true || busy !== null)
                    return;
                flow.starting = true;
                const generation = ++flow.generation;
                // Harness denies new renderer windows and dispatches only HTTP(S) URLs
                // to the system browser. An about:blank reservation cannot work there.
                const nativeHost = window.location?.protocol === 'dsh-app:';
                let popup = null;
                if (!nativeHost) {
                    try {
                        popup = window.open('about:blank', '_blank');
                        if (popup)
                            popup.opener = null;
                    }
                    catch { /* Retry with the real URL after validation. */ }
                }
                const closeBlank = () => { try {
                    if (popup && popup.location.href === 'about:blank')
                        popup.close();
                }
                catch { } };
                setBusy('browser');
                setBrowserAuth({ stage: 'opening', url: '', error: '', blocked: !popup });
                let createdSession = '';
                try {
                    const result = await postRoute('/auth/browser/start', {});
                    createdSession = typeof result.sessionId === 'string' ? result.sessionId : '';
                    if (flow.disposed || generation !== flow.generation) {
                        closeBlank();
                        if (createdSession)
                            await postRoute('/auth/browser/cancel', { sessionId: createdSession }).catch(() => { });
                        return;
                    }
                    if (!result.ok || !createdSession || typeof result.authorizeUrl !== 'string') {
                        throw new Error(t('auth.failed'));
                    }
                    const url = new URL(result.authorizeUrl);
                    if (url.protocol !== 'https:' || url.hostname !== 'codearts.huaweicloud.com' || (url.port && url.port !== '443') || url.pathname !== '/portal/authorize' || url.username || url.password || url.hash)
                        throw new Error(t('auth.failed'));
                    const expiresAt = Number(result.expiresAt);
                    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now())
                        throw new Error(t('auth.timeout'));
                    flow.sessionId = createdSession;
                    let blocked = false;
                    try {
                        if (popup) {
                            popup.location.href = url.href;
                            blocked = !!popup.closed;
                        }
                        else {
                            // Electron returns null even when shell.openExternal succeeds.
                            window.open(url.href, '_blank', 'noopener,noreferrer');
                            blocked = !nativeHost;
                        }
                    }
                    catch (error) {
                        blocked = true;
                        closeBlank();
                    }
                    setBrowserAuth({ stage: 'waiting_browser', url: url.href, error: '', blocked });
                    const poll = async () => {
                        if (flow.disposed || generation !== flow.generation || flow.polling || flow.sessionId !== createdSession)
                            return;
                        flow.polling = true;
                        const request = new AbortController();
                        flow.request = request;
                        try {
                            const reply = await getRoute(`/auth/browser/status?sessionId=${encodeURIComponent(createdSession)}`, { signal: request.signal });
                            if (flow.disposed || generation !== flow.generation || flow.sessionId !== createdSession)
                                return;
                            if (!reply.ok || reply.sessionId !== createdSession || !['waiting_browser', 'exchanging', 'complete', 'failed', 'cancelled', 'timeout'].includes(reply.stage))
                                throw new Error(t('auth.failed'));
                            if (reply.stage === 'waiting_browser' || reply.stage === 'exchanging') {
                                if (Date.now() >= expiresAt) {
                                    flow.sessionId = '';
                                    stopBrowserPoll();
                                    setBusy(null);
                                    setBrowserAuth({ stage: 'timeout', url: '', error: '', blocked: false });
                                    void postRoute('/auth/browser/cancel', { sessionId: createdSession }).catch(() => { });
                                    return;
                                }
                                setBrowserAuth({ stage: reply.stage, url: url.href, error: '', blocked });
                                return;
                            }
                            flow.sessionId = '';
                            stopBrowserPoll();
                            setBusy(null);
                            setBrowserAuth({ stage: reply.stage === 'complete' && reply.added === false ? 'updated' : reply.stage, url: '', error: reply.stage === 'failed' ? String(reply.error ?? t('auth.failed')) : '', blocked: false });
                            if (reply.stage === 'complete') {
                                browserCallbacks.current.onResult({ kind: 'success', accountId: reply.accountId, text: t(reply.added === false ? 'auth.updated' : 'auth.complete') });
                                creditsChanged();
                                try {
                                    await browserCallbacks.current.onChanged();
                                }
                                catch {
                                    if (!flow.disposed)
                                        browserCallbacks.current.onResult({ kind: 'success', text: t('auth.refreshFailed') });
                                }
                            }
                        }
                        catch (error) {
                            if (flow.disposed || generation !== flow.generation || request.signal.aborted)
                                return;
                            flow.sessionId = '';
                            stopBrowserPoll();
                            setBusy(null);
                            setBrowserAuth({ stage: 'failed', url: '', error: t('auth.failed'), blocked: false });
                            void postRoute('/auth/browser/cancel', { sessionId: createdSession }).catch(() => { });
                        }
                        finally {
                            if (flow.request === request) {
                                flow.request = null;
                                flow.polling = false;
                            }
                        }
                    };
                    flow.timer = setInterval(() => { void poll(); }, 1000);
                    void poll();
                }
                catch (error) {
                    closeBlank();
                    if (createdSession)
                        void postRoute('/auth/browser/cancel', { sessionId: createdSession }).catch(() => { });
                    if (!flow.disposed && generation === flow.generation) {
                        flow.sessionId = '';
                        setBusy(null);
                        setBrowserAuth({ stage: 'failed', url: '', error: t('auth.failed'), blocked: false });
                    }
                }
                finally {
                    if (generation === flow.generation)
                        flow.starting = false;
                }
            };
            const [ak, setAk] = useState('');
            const [sk, setSk] = useState('');
            const [busy, setBusy] = useState(null);
            const actionBusy = busy !== null || disabled === true;
            const [preview, setPreview] = useState(null);
            const [importError, setImportError] = useState('');
            const importTrigger = useRef(null);
            const fileInput = useRef(null);
            /** The picked file's text, held here: the picker closes immediately, so
             *  there is no File on screen between preview and confirm. */
            const importText = useRef('');
            const importInFlight = useRef(false);
            const akInput = useRef(null);
            useEffect(() => {
                if (!updateTarget)
                    return;
                setExpanded(true);
                setAuthMode(updateTarget.authType === 'browser' ? 'browser' : 'keys');
                setAk('');
                setSk('');
                if (updateTarget.authType !== 'browser')
                    akInput.current?.focus();
            }, [updateTarget]);
            const add = useCallback(async () => {
                if (ak.trim() === '' || sk.trim() === '') {
                    onResult({ kind: 'error', text: t('account.needBoth') });
                    return;
                }
                setBusy('add');
                try {
                    const result = await postRoute('/accounts/add', { ak, sk });
                    if (result.ok) {
                        setAk('');
                        setSk('');
                        setExpanded(false);
                        onResult({ kind: 'success', accountId: result.id, text: result.added ? t('pool.added') : t('pool.updated') });
                        creditsChanged();
                        await onChanged();
                    }
                    else {
                        onResult({ kind: 'error', text: result.error ?? t('account.saveFail') });
                    }
                }
                catch (error) {
                    onResult({ kind: 'error', text: `${t('account.saveFail')}：${error.message}` });
                }
                finally {
                    setBusy(null);
                }
            }, [ak, sk, onChanged, onResult]);
            /** Read the picked file and show what it contains before writing. */
            const readFile = useCallback(async (file) => {
                if (importInFlight.current)
                    return;
                importInFlight.current = true;
                setBusy('import');
                setPreview(null);
                setImportError('');
                importText.current = '';
                try {
                    if (file.size > accountFileLimit)
                        throw new Error(t('account.fileTooLarge'));
                    const text = await file.text();
                    const result = await postRoute('/accounts/preview', { text });
                    if (result.ok && Array.isArray(result.accounts) && result.accounts.length) {
                        importText.current = text;
                        setPreview({ skipped: result.skipped, accounts: result.accounts });
                    }
                    else {
                        onResult({ kind: 'error', text: result.error ?? t('pool.importEmpty') });
                    }
                }
                catch (error) {
                    onResult({ kind: 'error', text: error.message });
                }
                finally {
                    importInFlight.current = false;
                    setBusy(null);
                }
            }, [onResult]);
            const cancelImport = () => {
                if (importInFlight.current)
                    return;
                importText.current = '';
                setPreview(null);
                setImportError('');
            };
            const confirmImport = useCallback(async () => {
                // A confirmed import can rotate a refresh token. Reject duplicate
                // clicks even before the disabled state reaches the next render.
                if (importInFlight.current || !importText.current)
                    return;
                importInFlight.current = true;
                setBusy('import');
                setImportError('');
                try {
                    const result = await postRoute('/accounts/import', { text: importText.current });
                    if (!result.ok)
                        throw new Error(result.error ?? t('pool.importEmpty'));
                    setPreview(null);
                    importText.current = '';
                    onResult({
                        kind: 'success',
                        text: t('pool.importResult')
                            .replace('{added}', result.added)
                            .replace('{updated}', result.updated)
                            .replace('{skipped}', result.skipped),
                    });
                    creditsChanged();
                    await onChanged();
                }
                catch (error) {
                    if (importText.current)
                        setImportError(error.message);
                    else
                        onResult({ kind: 'error', text: error.message });
                }
                finally {
                    importInFlight.current = false;
                    setBusy(null);
                }
            }, [onChanged, onResult]);
            return h('div', { className: 'dcad-account-tools' }, !recovery && (hasAccounts || external) ? h(AccountToolsBar, { expanded, setExpanded, disabled: actionBusy }, h('button', {
                type: 'button', className: 'dcad-btn', disabled: actionBusy,
                ref: importTrigger, 'aria-haspopup': 'dialog', onClick: () => fileInput.current?.click(),
            }, busy === 'import' ? t('pool.importing') : t('pool.import')), hasAccounts ? h('button', {
                type: 'button', className: 'dcad-btn', onClick: onExport, disabled: actionBusy,
                title: t('pool.exportHint'),
            }, exportBusy ? t('pool.exporting') : t('pool.export')) : null) : null, h(AccountEntry, {
                expanded, setExpanded, disabled: actionBusy,
                title: !hasAccounts && !external ? t('start.title') : null,
                alternate: t('auth.keys'), alternateSelected: authMode === 'keys',
                onSelect: keys => setAuthMode(keys ? 'keys' : 'browser'),
                extra: !hasAccounts && !external ? h('button', { type: 'button', className: 'dcad-btn-xs', disabled: actionBusy,
                    ref: importTrigger, 'aria-haspopup': 'dialog', onClick: () => fileInput.current?.click() }, busy === 'import' ? t('pool.importing') : t('pool.import')) : null,
                recoveryHeader: recovery ? h('div', { className: 'dcad-row' }, h('strong', null, updateTarget.label), h('button', { type: 'button', className: 'dcad-btn-xs', disabled: actionBusy, onClick: onDismiss }, t('pool.cancel'))) : null,
            }, authMode === 'browser' ? h(BrowserAuthorization, {
                prefix, hint: t(recovery ? 'diag.repairHint' : 'auth.hint'), browserAuth, actionBusy, startBrowser, cancelBrowser,
            }) : null, authMode === 'keys' && updateTarget ? h('p', { className: 'dcad-hint' }, t('health.updateHint').replace('{name}', updateTarget.label)) : null, authMode === 'keys' ? h(AccountCredentialForm, {
                safety: t('account.keySafety'), helpTitle: t('account.whereToGet'), help: t('account.whereToGetBody'),
                submitLabel: t(busy === 'add' ? 'account.saving' : recovery ? 'health.update' : 'pool.add'),
                canSubmit: !actionBusy && Boolean(ak.trim() && sk.trim()), disabled: actionBusy,
                onSubmit: (event) => { event.preventDefault(); if (!actionBusy)
                    void add(); },
            }, h('div', { className: 'dcad-fields' }, h('label', { className: 'dcad-form-field', htmlFor: prefix + 'ak2' }, t('account.ak'), h('input', {
                ref: akInput, id: prefix + 'ak2', className: 'dcad-input', value: ak, autoComplete: 'off',
                placeholder: t('account.placeholderAk'), disabled: actionBusy,
                'aria-label': t('account.ak'), onChange: (event) => setAk(event.target.value),
            })), h(SecretField, {
                id: prefix + 'sk2', label: t('account.sk'), value: sk, autoComplete: 'off',
                expanded, disabled: actionBusy, placeholder: t('account.placeholderSk'),
                onChange: event => setSk(event.target.value),
            }))) : null), recovery ? null : h('input', {
                ref: fileInput, type: 'file', accept: 'application/json,.json,.csv,.txt',
                className: 'dcad-file-input', tabIndex: -1, 'aria-hidden': true,
                onChange: (event) => {
                    const file = event.target.files?.[0];
                    event.target.value = '';
                    if (file !== undefined)
                        void readFile(file);
                },
            }), preview && h(ImportConfirmation, {
                preview, error: importError, busy: busy === 'import', disabled: actionBusy, trigger: importTrigger,
                cancel: cancelImport, confirm: confirmImport,
            }));
        }
        /**
         * The check-in cell text for one account.
         *
         * Two daily campaigns run at once, so a single "done / due" word would hide
         * half the state. Show the campaign count when there is more than one, and
         * keep the old single word otherwise so the cell stays as terse as before.
         */
        function checkinCampaignsOf(checkin) {
            return Array.isArray(checkin?.campaigns) ? checkin.campaigns : [];
        }
        function checkinRetryState(item, now) {
            if (!item || item.claimedToday)
                return null;
            const state = item.retryState;
            if (state === 'cooling' && Number.isFinite(item.nextRetryAt) && item.nextRetryAt <= now)
                return 'ready';
            return ['in_progress', 'cooling', 'ready', 'exhausted', 'skipped'].includes(state) ? state : null;
        }
        function checkinRetrySummary(checkin, now) {
            const campaigns = checkinCampaignsOf(checkin);
            const states = (campaigns.length ? campaigns : [checkin]).map(item => checkinRetryState(item, now));
            return ['in_progress', 'ready', 'cooling', 'exhausted', 'skipped'].find(state => states.includes(state)) ?? null;
        }
        function checkinRetryDeadline(checkin, now) {
            const campaigns = checkinCampaignsOf(checkin);
            const items = campaigns.length ? campaigns : [checkin];
            let earliest = null;
            for (const item of items) {
                const at = item?.nextRetryAt;
                if (checkinRetryState(item, now) === 'cooling' && Number.isFinite(at) && at <= 8640000000000000) {
                    earliest = Math.min(earliest ?? Infinity, at);
                }
            }
            return earliest;
        }
        function checkinPoolHint(accounts, now, nextRetryAt) {
            if (nextRetryAt !== null)
                return t('pool.checkinWaitUntil').replace('{time}', formatTime(nextRetryAt));
            if (accounts.some(account => checkinRetrySummary(account.checkin, now) === 'in_progress'))
                return t('pool.checkinInProgressHint');
            if (accounts.some(account => !account.checkin || account.checkin.reason && !checkinRetrySummary(account.checkin, now)))
                return t('pool.checkinInspect');
            if (accounts.some(account => checkinRetrySummary(account.checkin, now) === 'exhausted'))
                return t('pool.checkinAllExhausted');
            return null;
        }
        // Wake the visible controls when a cooldown expires, without any network I/O.
        function useDeadline(deadline) {
            const [, setNow] = useState(0);
            useEffect(() => {
                if (!Number.isFinite(deadline))
                    return;
                let timer;
                const arm = () => {
                    const remaining = deadline - Date.now();
                    if (remaining <= 0) {
                        setNow(Date.now());
                        return;
                    }
                    timer = setTimeout(() => {
                        if (Date.now() >= deadline)
                            setNow(Date.now());
                        else
                            arm();
                    }, Math.min(2147483647, remaining));
                };
                arm();
                return () => clearTimeout(timer);
            }, [deadline]);
        }
        function checkinCellText(checkin, t, now = Date.now()) {
            // A bare dash here sits one column away from the credit column's own dash,
            // and two dashes side by side read as a rendering fault rather than as
            // "there is nothing to say". Every "nothing" state says what it means.
            if (!checkin)
                return t('pool.checkinUnknown');
            if (checkin.office)
                return t(checkin.claimedToday ? 'office.checkedIn' : 'office.notCheckedIn');
            // A failed read is a failure, not "no campaign": misreporting it as one
            // hides the reason and invites a pointless "nothing to sign" conclusion.
            const retry = checkinRetrySummary(checkin, now);
            const campaigns = checkinCampaignsOf(checkin);
            const done = campaigns.filter((campaign) => campaign.claimedToday).length;
            if (checkin.reason)
                return `${t('pool.checkinFailedRead')}${retry ? ` · ${t(`pool.checkin.${retry}`)}` : ''}`;
            if (retry && done === 0)
                return t(`pool.checkin.${retry}`);
            if (campaigns.length === 0) {
                return checkin.claimedToday
                    ? t('pool.checkinDone')
                    : checkin.claimable
                        ? t('pool.checkinPending')
                        : t('pool.checkinNone');
            }
            if (done === campaigns.length)
                return t('pool.checkinDone');
            // Nothing claimable and nothing done usually means no campaign upstream.
            // A bare dash reads as a rendering glitch next to the credit column's own
            // dash, so say what it means instead.
            if (done === 0 && !checkin.claimable)
                return t('pool.checkinNone');
            const progress = t('pool.checkinPerCampaign')
                .replace('{done}', String(done))
                .replace('{total}', String(campaigns.length));
            return retry ? `${progress} · ${t(`pool.checkin.${retry}`)}` : progress;
        }
        /** A visual state derived from check-in data, never from translated copy. */
        function checkinCellState(checkin, now = Date.now()) {
            if (!checkin)
                return 'unknown';
            if (checkin.office)
                return checkin.claimedToday ? 'done' : 'pending';
            if (checkin.reason)
                return 'error';
            const retry = checkinRetrySummary(checkin, now);
            if (retry)
                return ['exhausted', 'skipped'].includes(retry) ? 'error' : 'progress';
            const campaigns = checkinCampaignsOf(checkin);
            if (campaigns.length === 0) {
                if (checkin.claimedToday)
                    return 'done';
                return checkin.claimable ? 'pending' : 'none';
            }
            const done = campaigns.filter((campaign) => campaign.claimedToday).length;
            if (done === campaigns.length)
                return 'done';
            if (done === 0 && !checkin.claimable)
                return 'none';
            return done === 0 ? 'pending' : 'progress';
        }
        /** The tooltip listing each campaign, so the count is never a mystery. */
        function checkinTitle(checkin, t, now = Date.now(), dailyCheckinEnabled = false) {
            const campaigns = checkinCampaignsOf(checkin);
            const unavailable = Array.isArray(checkin?.unavailable) ? checkin.unavailable : [];
            const attempted = item => Number.isInteger(item?.attemptCount) && item.attemptCount > 0;
            if (!checkin?.reason && campaigns.length <= 1 && unavailable.length === 0 &&
                !attempted(checkin) && !campaigns.some(attempted))
                return null;
            const describe = item => {
                const lines = [];
                const retry = checkinRetryState(item, now);
                if (retry)
                    lines.push(t(`pool.checkin.${retry}`));
                if (attempted(item))
                    lines.push(t('pool.checkinAttempts').replace('{count}', String(item.attemptCount)).replace('{max}', String(item.maxAttempts ?? 3)));
                if (retry === 'cooling' && Number.isFinite(item.nextRetryAt))
                    lines.push(t('pool.checkinRetryAt').replace('{time}', formatTime(item.nextRetryAt)));
                if (retry === 'cooling' || retry === 'ready')
                    lines.push(t(dailyCheckinEnabled && item.daily !== false ? 'pool.checkinAutoRetry' : 'pool.checkinManualRetry'));
                if (item.lastError || item.reason)
                    lines.push(String(item.lastError || item.reason));
                return lines;
            };
            const lines = campaigns.map(campaign => {
                const mark = campaign.claimedToday ? '✓' : campaign.claimable || checkinRetryState(campaign, now) === 'ready' ? '·' : '✕';
                return [`${mark} ${campaign.label}`, ...describe(campaign)].join(' · ');
            });
            if (checkin?.reason)
                lines.unshift(String(checkin.reason));
            if (!campaigns.length)
                lines.push(...describe(checkin).filter(line => line !== checkin?.reason));
            // Say why the others are missing instead of silently dropping them.
            for (const item of unavailable) {
                const key = item.reason === 'auto' ? 'pool.checkinAuto' : item.reason === 'claimed' ? 'pool.checkinAlreadyClaimed' : 'pool.checkinNeedsCondition';
                lines.push(`✕ ${item.label}（${t(key)}）`);
            }
            return lines.join('\n');
        }
        function CheckinCell({ account, now, dailyCheckinEnabled, disabled, running, onRetryCheckin }) {
            const checkin = account.checkin;
            const checkinState = checkinCellState(checkin, now);
            const checkinDetail = checkinTitle(checkin, t, now, dailyCheckinEnabled);
            const retry = checkinRetrySummary(checkin, now);
            const retryAt = checkinRetryDeadline(checkin, now);
            const due = checkinCampaignsOf(checkin).reduce((sum, item) => (item.claimable || checkinRetryState(item, now) === 'ready') && item.unit === 'CREDIT' && Number.isFinite(item.amount)
                ? sum + item.amount : sum, 0);
            const checkinBadge = h('span', { className: `dcad-checkin-badge dcad-checkin-${checkinState}` }, checkinState === 'done' ? h('span', { 'aria-hidden': true }, '✓') : null, checkinCellText(checkin, t, now));
            return h('div', { className: 'dcad-pool-probe-cell' }, checkinDetail === null
                ? h('div', { className: 'dcad-pool-probe-main' }, checkinBadge)
                : h('details', { className: 'dcad-checkin-details' }, h('summary', { className: 'dcad-pool-probe-main', title: checkinDetail, 'aria-label': t('pool.checkinDetails').replace('{name}', account.label) }, checkinBadge), h('div', { className: 'dcad-checkin-details-body' }, checkinDetail)), due > 0 ? h('span', { className: 'dcad-checkin-next' }, t('pool.checkinDue').replace('{amount}', formatCredits(due))) : null, retry === 'cooling' && retryAt !== null ? h('time', {
                className: 'dcad-checkin-next', dateTime: new Date(retryAt).toISOString(), title: formatTime(retryAt),
            }, t('pool.checkinRetryAt').replace('{time}', new Date(retryAt).toLocaleTimeString())) : null, retry === 'ready' ? h('button', {
                type: 'button', className: 'dcad-btn-xs', disabled,
                'aria-label': t('pool.checkinRetryLabel').replace('{name}', account.label),
                title: t('pool.checkinRetryLabel').replace('{name}', account.label),
                onClick: () => onRetryCheckin(account),
            }, running ? t('pool.checkinClaiming') : t('pool.checkinRetry')) : null);
        }
        /** Edit one account name in the browser's modal layer. */
        function AccountNameDialog({ account, office, busy, notice, onSave, onClose }) {
            const initialName = useRef(account.label);
            const [draftName, setDraftName] = useState(account.renameable ? account.label : '');
            const [submitted, setSubmitted] = useState(false);
            const input = useRef(null);
            const saving = useRef(false);
            const titleId = React.useId();
            const inputId = React.useId();
            const dialog = useModalDialog(undefined, input);
            function close() {
                dialog.current?.close();
                onClose();
            }
            function dismiss() {
                if (!busy && !saving.current)
                    close();
            }
            async function submit(event) {
                event.preventDefault();
                if (busy || saving.current)
                    return;
                saving.current = true;
                setSubmitted(true);
                try {
                    if (await onSave(account, draftName))
                        close();
                }
                finally {
                    saving.current = false;
                }
            }
            return h('dialog', {
                ref: dialog, className: 'dcad-account-name-dialog',
                'aria-labelledby': titleId, 'aria-modal': true, 'aria-busy': busy,
                onCancel: (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    dismiss();
                },
                onKeyDown: (event) => {
                    if (event.key === 'Escape')
                        event.stopPropagation();
                },
            }, h('form', { className: 'dcad-account-name-form', onSubmit: submit }, h('h3', { id: titleId, className: 'dcad-account-name-title' }, t('pool.editName')), h('div', { className: 'dcad-account-name-field' }, h('label', { htmlFor: inputId }, t('pool.namePlaceholder')), h('input', {
                ref: input, id: inputId, type: 'text', autoFocus: true,
                className: 'dcad-input dcad-account-name-input',
                value: draftName, placeholder: t('pool.namePlaceholder'),
                'aria-label': t('pool.namePlaceholder'), disabled: busy,
                onChange: (event) => { setDraftName(event.target.value); setSubmitted(false); },
            })), office && initialName.current !== account.label
                ? h('p', { className: 'dcad-hint' }, t('office.savedName').replace('{name}', () => account.label)) : null, submitted && notice?.kind === 'error' ? h(FeatureNotice, { notice }) : null, h('div', { className: 'dcad-account-name-actions' }, h('button', { type: 'button', className: 'dcad-btn', disabled: busy, onClick: dismiss }, t('pool.cancelName')), h('button', { type: 'submit', className: 'dcad-btn dcad-btn-primary', disabled: busy }, busy ? t('pool.savingName') : t('pool.saveName')))));
        }
        /** Keep the saved default distinct from the first candidate for new requests.
         * Routing order follows the account store, never the checkbox click order. */
        function routingView(pool, now, preferences = pool?.routing, resolved = null) {
            const rows = pool?.accounts ?? [];
            const savedId = pool?.activeId ?? rows.find(row => row.active)?.id ?? rows[0]?.id;
            // An environment pair bypasses the pool even when its verification
            // fails and the default resolver falls back to another source.
            const environment = pool?.routing?.environmentOverride ?? resolved?.source === 'env';
            const environmentFallback = environment && resolved?.ok
                ? resolved.source === 'codearts' ? t('pool.localClient')
                    : resolved.source === 'file' && resolved.accountId === savedId ? rows.find(row => row.id === savedId)?.label : null
                : null;
            const enabled = preferences?.enabled === true;
            const members = new Set(preferences?.memberIds ?? rows.filter(row => row.inPool).map(row => row.id));
            const cooling = new Set((pool?.routing?.cooldowns ?? []).filter(item => item.until > now).map(item => item.id));
            const order = pool?.routing?.candidateIds;
            // The server and sender share this order. Retain a preview for older
            // hosts or a membership save whose refreshed snapshot is still pending.
            const ordered = enabled && Array.isArray(order) && order.length === members.size && order.every(id => members.has(id));
            const available = rows.filter(row => enabled ? members.has(row.id) && !cooling.has(row.id) : row.id === savedId);
            const byId = new Map(available.map(row => [row.id, row]));
            const candidates = ordered ? order.map(id => byId.get(id)).filter(Boolean) : available;
            const preferred = environment ? null : ordered ? candidates[0] : byId.get(savedId) ?? candidates[0];
            const accounts = rows.map(row => {
                const active = row.id === preferred?.id;
                const needsJoin = !environment && enabled && !members.has(row.id);
                const role = environment ? row.id === savedId ? 'pool.saved' : null
                    : active ? 'pool.current' : needsJoin ? 'pool.outside'
                        : enabled ? cooling.has(row.id) ? 'pool.cooling' : 'pool.backup' : null;
                return { ...row, active, needsJoin, role, cooling: cooling.has(row.id),
                    saved: row.id === savedId,
                    switchLabel: t(needsJoin ? 'pool.joinTo' : 'chip.switchTo').replace('{account}', row.label),
                    switchDisabled: environment || (active && row.id === savedId),
                };
            }).sort((a, b) => Number(b.active) - Number(a.active));
            const backups = candidates.filter(row => row.id !== preferred?.id && !['insufficient', 'credentials'].includes(row.health?.state));
            const memberCount = rows.filter(row => members.has(row.id)).length;
            const noBackup = memberCount < 2 || !backups.length;
            const backupLabel = memberCount < 2 ? t(rows.length < 2 ? 'pool.addBackup' : 'pool.noBackup')
                : noBackup ? t('pool.noneReady') : t('pool.backups').replace('{count}', String(backups.length));
            return { accounts, environment, environmentFallback, enabled, preferred, memberCount, backupLabel, noBackup, savedId,
                lastRequest: pool?.routing?.lastRequest, lastSwitch: pool?.routing?.lastSwitch };
        }
        function RoutingSummary({ view, now, saving = false, compact = false }) {
            const { accounts, environment, enabled, preferred, lastRequest, lastSwitch } = view;
            const nameOf = id => accounts.find(row => row.id === id)?.label ?? t('pool.unknownAccount');
            const recent = lastRequest?.source === 'env' ? t('pool.environment') : lastRequest?.source === 'codearts' ? t('pool.localClient')
                : lastRequest?.accountId ? nameOf(lastRequest.accountId) : '';
            if (view.office && !saving && !recent)
                return null;
            const headline = saving ? t('pool.autoSaving')
                : view.office ? ''
                    : view.environmentFallback ? t('pool.environmentFallback').replace('{account}', view.environmentFallback)
                        : environment ? t('pool.autoEnvironment')
                            : !accounts.length ? '' : !preferred ? t(view.memberCount ? 'pool.noReady' : 'pool.autoEmpty')
                                : t('pool.preferred').replace('{account}', preferred.label) + (enabled ? ' · ' + view.backupLabel + ' · ' + t('pool.verifyModel') : '');
            const excluded = enabled && !environment && accounts.some(row => row.saved && row.needsJoin);
            return h('div', { id: compact ? undefined : 'dcad-pool-routing-hint', className: 'dcad-routing' }, headline ? h('p', { role: 'status', className: view.environmentFallback || (enabled && !environment && (!preferred || view.noBackup)) ? 'dcad-msg-warn' : undefined }, headline) : null, excluded ? h('p', null, t('pool.autoExcluded')) : null, recent ? h('p', { title: formatTime(lastRequest.at) }, t('pool.recent').replace('{account}', recent).replace('{time}', relativeTime(lastRequest.at, now))) : null, lastSwitch && ['selection', 'insufficient', 'rate_limited'].includes(lastSwitch.reason)
                ? h('p', { title: formatTime(lastSwitch.at) }, t('pool.lastSwitch').replace('{from}', nameOf(lastSwitch.fromId)).replace('{to}', nameOf(lastSwitch.toId)).replace('{reason}', t('pool.reason.' + lastSwitch.reason)), ' · ', relativeTime(lastSwitch.at, now))
                : null, !compact && !view.office ? h('details', { className: 'dcad-details', id: 'dcad-pool-routing-description' }, h('summary', null, t('pool.info')), h('p', null, t('pool.rule')), h('p', null, t(enabled ? 'pool.autoOn' : 'pool.autoOff')), h('p', null, t('pool.autoWhat'))) : null);
        }
        async function requestSwitch(account, undoToken) {
            const body = undoToken ? { undoToken } : { id: account.id, ...(account.needsJoin ? { joinPool: true } : {}) };
            const result = await postRoute('/accounts/activate', body);
            if (!result.ok)
                throw new Error(result.error ?? t('common.retryHint'));
            return {
                kind: 'success', id: result.activeId ?? account.id, undoToken: result.undoToken, routing: result.routing,
                text: undoToken ? t('pool.undone') : t(result.joined ? 'pool.joined' : 'pool.switched').replace('{account}', account.label),
            };
        }
        function switchedPool(pool, result) {
            if (!pool || !result.routing)
                return pool;
            return { ...pool, activeId: result.id, routing: result.routing,
                accounts: pool.accounts.map(entry => ({ ...entry, active: entry.id === result.id, inPool: result.routing.memberIds.includes(entry.id) })) };
        }
        function SwitchNotice({ notice, view, busy, onActivate }) {
            if (!notice)
                return null;
            const selected = view.accounts.find(row => row.id === notice.id);
            if (notice.undoToken && (!selected?.saved || selected.needsJoin || view.environment))
                return null;
            return h(React.Fragment, null, h(FeatureNotice, { notice }), notice.undoToken ? h('button', { type: 'button', className: 'dcad-btn-xs', disabled: busy,
                onClick: () => onActivate(selected, notice.undoToken) }, t('pool.undo')) : null);
        }
        function AccountModeBar({ control, label = t('pool.rewards'), note, hint, hintId }) {
            return h('div', { className: 'dcad-pool-modebar' }, h('b', { className: 'dcad-pool-modebar-label' }, label), hint ? h('details', { className: 'dcad-details' }, h('summary', null, t('pool.scopeInfo')), h('p', { id: hintId, className: 'dcad-pool-modebar-note' }, hint)) : null, h('div', { className: 'dcad-pool-modebar-row' }, h('span', { className: 'dcad-pool-modebar-note', role: 'status' }, note), control));
        }
        function AccountToolbar({ disabled, check, claim, connection, hint }) {
            return h('div', { className: 'dcad-pool-toolbar' }, ...[check, claim, connection].map(action => action ? h('button', {
                type: 'button', className: 'dcad-btn dcad-btn-xs',
                disabled: disabled || !!action.disabled, title: action.title, onClick: action.onClick,
            }, t(action.label)) : null), hint ? h('span', { className: 'dcad-hint', role: 'status' }, hint) : null);
        }
        function useAccountClock(enabled = true) {
            const [, setNow] = useState(0);
            useEffect(() => {
                if (!enabled)
                    return;
                const timer = setInterval(() => setNow(Date.now()), 30000);
                return () => clearInterval(timer);
            }, [enabled]);
            return Date.now();
        }
        /**
         * The account pool.
         *
         * Batch checks and check-in sit above the account rows. Each row provides
         * manual switching and keeps identity, balances and health aligned.
         */
        function CodeArtsAccountPool({ pool, threshold, resolvedAccount, rowAction, rowNotice, busy, onActivate, onRename, onRemove, onCheckAll, onCheckinAll, onTest, dailyCheckinEnabled, dailyCheckinSaving, onDailyCheckinChange, onUpdateCredentials, routingPreferences, routingSaving, onRoutingChange, onRetryCheckin, }) {
            const now = useAccountClock();
            const accounts = pool?.accounts ?? [];
            // Re-enable eligible rows at the deadline without polling or sending a claim.
            const retryDeadlines = accounts.map(account => checkinRetryDeadline(account.checkin, now)).filter(Number.isFinite);
            const nextRetryAt = retryDeadlines.length ? Math.min(...retryDeadlines) : null;
            useDeadline(nextRetryAt);
            const busyId = rowAction?.id ?? null;
            // `busy` is the KIND ('checkin' | 'test' | null); most checks only care
            // whether anything is running.
            const anyBusy = routingSaving || dailyCheckinSaving || (busy !== null && busy !== undefined && busy !== false);
            // Something to claim right now? The button is disabled otherwise, so a
            // press that cannot do anything never looks like a broken button.
            const anyClaimable = accounts.some((account) => account.checkin?.claimable || checkinRetrySummary(account.checkin, now) === 'ready');
            const checkinHint = anyClaimable ? null : checkinPoolHint(accounts, now, nextRetryAt);
            const allSigned = accounts.length > 0 && accounts.every((account) => account.checkin?.claimedToday === true);
            const view = routingView(pool, now, routingPreferences, resolvedAccount);
            const active = accounts.find((account) => account.id === view.savedId);
            const poolMembers = accounts.filter(account => routingPreferences.memberIds.includes(account.id));
            const hasPoolMember = poolMembers.length > 0;
            const toggleSwitch = () => onRoutingChange(routingPreferences.enabled
                ? { accountAutoSwitchEnabled: false }
                : { accountAutoSwitchEnabled: true, ...(!hasPoolMember ? { accountPoolIds: [(active ?? accounts[0]).id] } : { accountPoolIds: poolMembers.map(account => account.id) }) });
            const membership = routingPreferences.enabled ? { ids: routingPreferences.memberIds, members: poolMembers, onRoutingChange } : null;
            return h(AccountPool, {
                view, now, threshold, anyBusy, rowAction, rowNotice, onActivate, onRename, onRemove,
                onUpdateCredentials, dailyCheckinEnabled, onRetryCheckin, membership, routingSaving,
                autoSwitch: routingPreferences.enabled, toggleSwitch, routingDisabled: pool?.routing?.environmentOverride === true,
                creditStore: codeArtsThreshold,
                mode: {
                    control: h('button', {
                        type: 'button', className: `dcad-switch${dailyCheckinEnabled === true ? ' dcad-switch-on' : ''}`,
                        role: 'switch', 'aria-checked': dailyCheckinEnabled === true, 'aria-busy': dailyCheckinSaving,
                        'aria-describedby': 'dcad-daily-checkin-hint', disabled: anyBusy || busyId !== null,
                        'aria-label': t('pool.dailyCheckin'), title: t('start.checkin'), onClick: () => onDailyCheckinChange(dailyCheckinEnabled !== true),
                    }),
                    note: t(dailyCheckinSaving ? 'pool.dailyCheckinSaving' : 'pool.dailyCheckin'),
                    hint: t('pool.dailyCheckinHint'), hintId: 'dcad-daily-checkin-hint',
                },
                toolbar: {
                    hint: checkinHint,
                    check: { label: busy === 'check-all' ? 'pool.checkAllLoading' : 'pool.checkAll', onClick: onCheckAll },
                    claim: {
                        label: busy === 'checkin' ? 'pool.checkinClaiming' : allSigned ? 'pool.allSigned' : 'pool.checkinAll',
                        title: anyClaimable ? t('pool.checkinAllHint') : checkinHint ?? t('pool.checkinNoneToday'),
                        disabled: !anyClaimable, onClick: onCheckinAll,
                    },
                    connection: onTest ? { label: busy === 'test' ? 'account.testing' : 'account.test', onClick: onTest } : null,
                },
            });
        }
        /** Both channels use the same account controls and table. The channel
         * supplies the actions it can perform and the state of each account. */
        function AccountPool({ view, now, threshold, anyBusy, rowAction, rowNotice, onActivate, onRename, onRemove, onUpdateCredentials, dailyCheckinEnabled, onRetryCheckin, membership, routingSaving, autoSwitch, toggleSwitch, routingDisabled, mode, creditStore, toolbar }) {
            const [editingId, setEditingId] = useState(null);
            const { accounts } = view;
            const editingAccount = accounts.find(account => account.id === editingId);
            const busyId = rowAction?.id ?? null;
            const disabled = anyBusy || busyId !== null;
            return h('div', { className: 'dcad-pool' }, h('div', { className: 'dcad-pool-card-head' }, h('div', { className: 'dcad-pool-head' }, h('h2', { className: 'dcad-pool-card-title' }, t('pool.title')), membership ? h('span', { className: 'dcad-pool-member-count' }, t('pool.memberCount').replace('{selected}', String(membership.members.length)).replace('{total}', String(accounts.length))) : null), toggleSwitch ? h('div', { className: 'dcad-pool-auto-control' }, h('span', null, t('pool.autoSwitch')), h('button', { type: 'button', className: `dcad-switch${autoSwitch ? ' dcad-switch-on' : ''}`, role: 'switch',
                'aria-label': t('pool.autoSwitchLabel'), 'aria-checked': autoSwitch, 'aria-busy': routingSaving,
                'aria-describedby': view.office ? undefined : 'dcad-pool-routing-description dcad-pool-routing-hint',
                title: view.office ? t('office.auto') : undefined,
                disabled: disabled || !accounts.length || routingDisabled === true, onClick: toggleSwitch })) : null), h(RoutingSummary, { view, now, saving: routingSaving }), mode ? h(AccountModeBar, mode) : null, creditStore && accounts.length ? h(CreditAlerts, { accounts, threshold, store: creditStore }) : null, accounts.length ? h(AccountToolbar, { ...toolbar, disabled }) : null, accounts.length === 0
                ? h('p', { className: 'dcad-hint' }, t('pool.empty'))
                : h('div', { className: 'dcad-pool-table' }, ...view.accounts.map((account) => {
                    const rowBusy = busyId === account.id;
                    const editLabel = account.editLabel ?? (account.health?.state === 'credentials' ? t('health.update') : null);
                    return h('div', {
                        key: account.id,
                        className: `dcad-pool-row${account.active ? ' dcad-pool-row-current' : ''}`,
                        'aria-busy': rowBusy,
                    }, h('div', { className: 'dcad-pool-col-account' }, h('div', { className: 'dcad-pool-account-row' }, membership ? h('input', { type: 'checkbox', className: 'dcad-pool-member', checked: membership.ids.includes(account.id), disabled: disabled || routingDisabled || (membership.members.length === 1 && membership.ids.includes(account.id)), 'aria-label': t('pool.member').replace('{name}', account.label), 'aria-describedby': 'dcad-pool-routing-description dcad-pool-routing-hint', onChange: (event) => {
                            const nextIds = event.target.checked ? [...new Set([...membership.ids, account.id])] : membership.ids.filter(id => id !== account.id);
                            if (!accounts.some(candidate => nextIds.includes(candidate.id)))
                                return;
                            membership.onRoutingChange({ accountPoolIds: nextIds });
                        } }) : null, account.role ? h('span', { className: account.active ? 'dcad-current-tag' : 'dcad-pool-sub' }, t(account.role)) : null, account.saved && !account.active && !view.environment ? h('span', { className: 'dcad-pool-sub' }, t('pool.saved')) : null, h('b', { className: 'dcad-pool-account-name' }, account.label), onRename && !account.managed ? h('button', {
                        type: 'button', className: 'dcad-btn-xs', disabled,
                        'aria-label': `${t('pool.editName')}：${account.label}`,
                        onClick: () => setEditingId(account.id),
                    }, t('pool.editName')) : null)), h('div', { className: 'dcad-pool-probe' }, h('div', { className: `dcad-health${account.health?.state && account.health.state !== 'available' ? ' dcad-health-bad' : ''}` }, h('span', null, account.healthLabel ?? t(`health.${account.health?.state ?? 'unknown'}`)), account.health?.checkedAt ? h('time', {
                        dateTime: new Date(account.health.checkedAt).toISOString(),
                        title: `${t('health.checked')} ${formatTime(account.health.checkedAt)}`,
                    }, relativeTime(account.health.checkedAt, now)) : null),
                    // The masked AK is only a second identity line when the
                    // name above is something the user chose. For an unnamed
                    // account `label` IS the masked AK, and printing it twice
                    // in one row just looks like a rendering bug.
                    account.sourceLabel ? h('span', { title: account.sourceTitle }, account.sourceLabel) : account.renameable
                        ? h('span', null, account.akMasked)
                        : account.accountName && account.accountName !== account.label
                            ? h('span', null, account.accountName)
                            : null, account.error ? h('details', { className: 'dcad-details dcad-account-error' }, h('summary', null, t('health.details')), h('p', null, account.error)) : null), h('div', { className: 'dcad-pool-credits-row' }, h('span', { className: 'dcad-pool-amount' }, h('span', { className: 'dcad-pool-credit-label' }, t('pool.colCredits')), h('span', { className: 'dcad-account-credits' }, account.credit ? formatCredits(account.credit.remain) : '—')), isLowCredit(account, threshold) ? h('span', { className: 'dcad-tag dcad-tag-warn' }, t('credit.low')) : null, h(CreditStatus, { account, now }), account.credit?.plan ? h('span', { className: 'dcad-pool-sub' }, account.credit.plan) : null,
                    // Warn about credits that lapse. The amount is real; the
                    // deadline is not knowable from this gateway, so the chip
                    // states the amount and never a date it would have to invent.
                    !account.creditStale && account.credit?.expiring > 0
                        ? h('span', { className: 'dcad-tag-row' }, h('span', {
                            className: 'dcad-tag dcad-tag-warn',
                            title: t('pool.expiringHint'),
                        }, t('pool.expiring').replace('{amount}', Number(account.credit.expiring).toLocaleString())))
                        : null), account.checkinManaged ? h('div', { className: 'dcad-pool-probe-cell dcad-hint' }, account.checkinManaged) : h(CheckinCell, {
                        account, now, dailyCheckinEnabled, disabled: anyBusy || busyId !== null,
                        running: rowBusy && rowAction?.kind === 'checkin', onRetryCheckin,
                    }), h('div', { className: 'dcad-pool-col-actions' }, editLabel ? h('button', {
                        type: 'button', className: 'dcad-btn-xs', disabled,
                        'aria-label': `${editLabel} · ${account.label}`,
                        onClick: () => onUpdateCredentials(account),
                    }, editLabel) : null, account.health?.state === 'insufficient' ? h('span', { className: 'dcad-hint' }, t('health.switch')) : null, h('div', { className: 'dcad-pool-actions' }, h('button', {
                        type: 'button', className: 'dcad-btn-xs',
                        disabled: account.switchDisabled || anyBusy || busyId !== null,
                        'aria-busy': rowBusy && rowAction?.kind === 'activate',
                        'aria-label': account.switchLabel,
                        onClick: () => onActivate(account),
                    }, t(account.needsJoin ? 'pool.joinActivate' : 'pool.activate')), h('button', {
                        type: 'button', className: 'dcad-btn-xs dcad-danger',
                        disabled: rowBusy || anyBusy || busyId !== null,
                        'aria-label': `${account.removeLabel ?? t('pool.remove')}：${account.label}`,
                        onClick: () => onRemove(account),
                    }, account.removeLabel ?? t('pool.remove')))), rowBusy && rowAction?.kind === 'activate'
                        ? h('div', { className: 'dcad-pool-feedback dcad-pool-switching', role: 'status' }, t('pool.switching'))
                        : rowNotice?.id === account.id && editingId !== account.id
                            ? h('div', { className: 'dcad-pool-feedback' }, h(SwitchNotice, { notice: rowNotice, view, busy: anyBusy || busyId !== null, onActivate }))
                            : null);
                })), editingAccount ? h(AccountNameDialog, {
                // Keep the draft and the failure message mounted while a 409 reloads the saved name.
                key: editingAccount.id, account: editingAccount, office: view.office,
                busy: anyBusy || busyId !== null,
                notice: rowNotice?.id === editingAccount.id ? rowNotice : null,
                onSave: onRename, onClose: () => setEditingId(null),
            }) : null);
        }
        // ── credentials tab ────────────────────────────────────────────────────
        function ExportConfirmation({ accounts, cancel, confirm }) {
            const title = React.useId();
            const description = React.useId();
            const dialog = useModalDialog();
            return h('dialog', {
                ref: dialog, className: 'dcad-account-name-dialog', 'aria-modal': true,
                'aria-labelledby': title, 'aria-describedby': description,
                onKeyDown: event => { if (event.key === 'Escape')
                    event.stopPropagation(); },
                onCancel: event => { event.preventDefault(); event.stopPropagation(); cancel(); },
            }, h('div', { className: 'dcad-account-name-form' }, h('h3', { className: 'dcad-account-name-title', id: title }, t('transfer.title').replace('{count}', accounts.length)), h('p', { className: 'dcad-hint', id: description }, t('transfer.warning')), h('ul', { className: 'dcad-transfer-list' }, ...accounts.map(row => h('li', { key: row.id }, row.label || row.akMasked))), h('div', { className: 'dcad-account-name-actions' }, h('button', { type: 'button', className: 'dcad-btn', autoFocus: true, onClick: cancel }, t('pool.cancel')), h('button', { type: 'button', className: 'dcad-btn dcad-btn-primary', onClick: () => confirm(accounts.map(row => row.id)) }, t('transfer.confirm')))));
        }
        function StartChat({ models, close, navigate, external, office = false }) {
            const { compatible: count, total } = useMemo(() => catalogCounts(models), [models]);
            const pending = !models || models.loading;
            const ready = !pending && models.providerEnabled !== false && models.source === 'gateway' && !models.error;
            const guidance = count ? (office ? 'office.choose' : 'start.choose') : (office ? 'office.noSelection' : 'start.none');
            return h('div', { className: 'dcad-card' }, h('div', { className: 'dcad-start', role: 'status' }, external ? h('strong', null, t('start.signedIn').replace('{source}', external)) : null, h('strong', null, pending ? t('start.syncing') : models.providerEnabled === false ? t('start.disabled')
                : ready ? t('start.count').replace('{total}', total).replace('{count}', count) : t('start.unconfirmed')), ready ? h('p', { className: 'dcad-hint' }, t(guidance)) : null), h('div', { className: 'dcad-row' }, ready && count > 0 && typeof close === 'function' ? h('button', { type: 'button', className: 'dcad-btn dcad-btn-primary', onClick: () => close() }, t('start.return')) : null, h('button', { type: 'button', className: 'dcad-btn', onClick: () => navigate('models') }, t('diag.models'))));
        }
        function accountCheckNotice(accounts) {
            const available = accounts.filter(row => row.health?.state === 'available').length;
            return {
                kind: available === accounts.length ? 'success' : 'warn',
                text: t('pool.checkAllResult').replace('{total}', String(accounts.length))
                    .replace('{available}', String(available)).replace('{unavailable}', String(accounts.length - available)),
            };
        }
        /** Both panels share the same in-flight claim, even across tab changes. */
        function useCheckin(reload) {
            const submitting = useRef(false);
            const [running, setRunning] = useState(null);
            const run = useCallback(async (account, publish) => {
                if (submitting.current)
                    return;
                submitting.current = true;
                setRunning({ id: account?.id, kind: 'checkin' });
                try {
                    const result = account ? await postRoute('/checkin/claim', { id: account.id }) : await postRoute('/checkin/claim-all', {});
                    const summary = result.summary;
                    if (!summary)
                        throw new Error(result.error ?? result.reason ?? t('common.retryHint'));
                    const { claimed, partial = 0, skipped = 0, failed = new Set(summary.failures?.map(failure => failure.id)).size } = summary;
                    const parts = [account
                            ? t(partial ? 'pool.checkinSinglePartial' : claimed ? 'pool.checkinSingleDone' : failed ? 'pool.checkinFailed' : 'pool.checkinNoneToday')
                            : t('pool.checkinResult').replace('{claimed}', claimed).replace('{partial}', partial).replace('{failed}', failed).replace('{skipped}', skipped)];
                    if (summary.creditAmount > 0)
                        parts.push(t('pool.checkinAmount').replace('{amount}', formatCredits(summary.creditAmount)));
                    if (partial || failed) {
                        const failures = summary.failures ?? [];
                        if (account) {
                            const reason = result.reason || result.error || failures.find(failure => failure.id === account.id)?.reason;
                            if (reason)
                                parts.push(reason);
                        }
                        if (Number.isFinite(summary.nextRetryAt)) {
                            parts.push(summary.nextRetryAt > Date.now() ? t('pool.checkinRetryAt').replace('{time}', formatTime(summary.nextRetryAt)) : t('pool.checkin.ready'));
                        }
                        if (!account) {
                            // Keep raw upstream errors in each account's expandable details.
                            const causes = new Set(failures.map(failure => failure.failureKind)
                                .filter(kind => ['network', 'gateway', 'credentials', 'rate_limited'].includes(kind)));
                            for (const cause of causes)
                                parts.push(t(`health.${cause}`));
                            parts.push(t('pool.checkinInspectFailures'));
                        }
                    }
                    publish({ kind: failed + partial === 0 ? 'success' : claimed + partial + skipped ? 'warn' : 'error', text: parts.join(' · ') });
                    if (claimed + partial > 0)
                        creditsChanged();
                    await reload();
                }
                catch (error) {
                    publish({ kind: 'error', text: `${t('pool.checkinFailed')}：${error.message}` });
                }
                finally {
                    submitting.current = false;
                    setRunning(null);
                }
            }, [reload]);
            return { run, running };
        }
        function AccountFeedback({ notice }) {
            if (!notice)
                return null;
            const error = notice.kind === 'error';
            return h('p', {
                className: `dcad-msg dcad-msg-${error ? 'error' : notice.kind === 'success' ? 'ok' : 'warn'}`,
                role: error ? 'alert' : 'status', 'aria-live': error ? 'assertive' : 'polite',
            }, notice.text);
        }
        function AccountTab({ status, pool, checkin, onChanged, onActivated, models, account: resolvedAccount, close, navigate }) {
            const [updateTarget, setUpdateTarget] = useState(null);
            const [exportRows, setExportRows] = useState(null);
            const threshold = useCreditThreshold();
            const exporting = useRef(false);
            const [busy, setBusy] = useState(null);
            const [rowAction, setRowAction] = useState(null);
            const [rowNotice, setRowNotice] = useState(null);
            const [notice, setNotice] = useState(null);
            const preferencesPending = useRef(false);
            const [dailyCheckinEnabled, setDailyCheckinEnabled] = useState(status?.settings?.dailyCheckinEnabled === true);
            const [dailyCheckinSaving, setDailyCheckinSaving] = useState(false);
            const [routingPreferences, setRoutingPreferences] = useState(() => ({ enabled: (pool?.routing?.enabled ?? status?.settings?.accountAutoSwitchEnabled) === true, memberIds: pool?.routing?.memberIds ?? status?.settings?.accountPoolIds ?? [] }));
            const [routingSaving, setRoutingSaving] = useState(false);
            useEffect(() => {
                if (!preferencesPending.current)
                    setRoutingPreferences({ enabled: (pool?.routing?.enabled ?? status?.settings?.accountAutoSwitchEnabled) === true, memberIds: pool?.routing?.memberIds ?? status?.settings?.accountPoolIds ?? [] });
            }, [status?.settings?.accountAutoSwitchEnabled, status?.settings?.accountPoolIds, pool?.routing?.enabled, pool?.routing?.memberIds]);
            useEffect(() => {
                setDailyCheckinEnabled(status?.settings?.dailyCheckinEnabled === true);
            }, [status?.settings?.dailyCheckinEnabled]);
            const credential = status?.credential;
            const reload = onChanged;
            /** One place to report an outcome, so every action gets the same voice. */
            const report = useCallback((next) => setNotice(next), []);
            /** Download the store as a JSON file. */
            const doExport = useCallback(async (confirmedIds) => {
                if (exporting.current)
                    return;
                exporting.current = true;
                setExportRows(null);
                setBusy('export');
                try {
                    // POST: this route returns plaintext credentials, so it refuses GET.
                    const result = await postRoute('/accounts/export', { confirmedIds });
                    if (!result.ok || typeof result.text !== 'string') {
                        report({ kind: 'error', text: result.error ?? t('pool.exportFailed') });
                        return;
                    }
                    if (typeof document === 'undefined' || typeof Blob === 'undefined') {
                        report({ kind: 'error', text: t('pool.exportFailed') });
                        return;
                    }
                    const stamp = new Date();
                    const pad = (n) => String(n).padStart(2, '0');
                    const name = `codearts-accounts-${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())}.json`;
                    const blob = new Blob([result.text], { type: 'application/json' });
                    if (blob.size > accountFileLimit)
                        throw new Error(t('account.fileTooLarge'));
                    const url = URL.createObjectURL(blob);
                    const anchor = document.createElement('a');
                    anchor.href = url;
                    anchor.download = name;
                    try {
                        document.body.appendChild(anchor);
                        anchor.click();
                    }
                    finally {
                        anchor.remove();
                        URL.revokeObjectURL(url);
                    }
                    report({ kind: 'success', text: `${t('pool.exported').replace('{name}', name)} · ${t('pool.exportHint')}` });
                }
                catch (error) {
                    report({ kind: 'error', text: error.message });
                }
                finally {
                    exporting.current = false;
                    setBusy(null);
                }
            }, [report]);
            const activating = useRef(false);
            const activate = useCallback(async (account, undoToken = '') => {
                if (activating.current || preferencesPending.current || (!undoToken && account.switchDisabled))
                    return;
                activating.current = true;
                setRowAction({ id: account.id, kind: 'activate' });
                setRowNotice(null);
                setNotice(null);
                try {
                    const result = await requestSwitch(account, undoToken);
                    onActivated(result);
                    creditsChanged();
                    await reload();
                    setRowNotice(result);
                }
                catch (error) {
                    setRowNotice({ id: account.id, kind: 'error', text: t(undoToken ? 'pool.undoFailed' : 'pool.switchFailed').replace('{account}', account.label).replace('{error}', error.message) });
                }
                finally {
                    activating.current = false;
                    setRowAction(null);
                }
            }, [reload, onActivated]);
            const rename = useCallback(async (account, label) => {
                setRowAction({ id: account.id, kind: 'rename' });
                setRowNotice(null);
                try {
                    const result = await postRoute('/accounts/rename', { id: account.id, label });
                    if (!result.ok)
                        throw new Error(result.error ?? t('common.retryHint'));
                    await reload();
                    setRowNotice({ id: account.id, kind: 'success', text: t('pool.nameSaved') });
                    return true;
                }
                catch (error) {
                    setRowNotice({ id: account.id, kind: 'error', text: `${t('pool.nameSaveFailed')}：${error.message}` });
                    return false;
                }
                finally {
                    setRowAction(null);
                }
            }, [reload]);
            const remove = useCallback(async (account) => {
                const ask = t('pool.removeConfirm');
                if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(ask))
                    return;
                setRowAction({ id: account.id, kind: 'remove' });
                setRowNotice(null);
                try {
                    const result = await postRoute('/accounts/remove', { id: account.id });
                    if (!result.ok)
                        throw new Error(result.error ?? t('common.retryHint'));
                    creditsChanged();
                    report({ kind: 'success', text: t('pool.remove') });
                    await reload();
                }
                catch (error) {
                    report({ kind: 'error', text: error.message });
                }
                finally {
                    setRowAction(null);
                }
            }, [reload, report]);
            const runCheckin = (account) => {
                if (checkin.running)
                    return;
                setRowNotice(null);
                setNotice(null);
                return checkin.run(account, next => account ? setRowNotice({ id: account.id, ...next }) : report(next));
            };
            const changeDailyCheckin = useCallback(async (enabled) => {
                if (preferencesPending.current)
                    return;
                preferencesPending.current = true;
                setDailyCheckinSaving(true);
                try {
                    const result = await postRoute('/preferences/save', { dailyCheckinEnabled: enabled });
                    if (!result.ok || typeof result.preferences?.dailyCheckinEnabled !== 'boolean')
                        throw new Error(result.error ?? t('pool.dailyCheckinFailed'));
                    setDailyCheckinEnabled(result.preferences.dailyCheckinEnabled);
                    await reload();
                }
                catch (error) {
                    report({ kind: 'error', text: `${t('pool.dailyCheckinFailed')}：${error.message}` });
                }
                finally {
                    preferencesPending.current = false;
                    setDailyCheckinSaving(false);
                }
            }, [dailyCheckinEnabled, reload, report]);
            const changeRouting = useCallback(async (patch) => {
                if (preferencesPending.current)
                    return;
                preferencesPending.current = true;
                setRoutingSaving(true);
                try {
                    const result = await postRoute('/preferences/save', patch);
                    const preferences = result.preferences;
                    if (!result.ok || typeof preferences?.accountAutoSwitchEnabled !== 'boolean' || !Array.isArray(preferences.accountPoolIds))
                        throw new Error(result.error ?? t('pool.autoFailed'));
                    setRoutingPreferences({ enabled: preferences.accountAutoSwitchEnabled, memberIds: preferences.accountPoolIds });
                    setRowNotice(null);
                    creditsChanged();
                    await reload();
                }
                catch (error) {
                    report({ kind: 'error', text: `${t('pool.autoFailed')}：${error.message}` });
                }
                finally {
                    preferencesPending.current = false;
                    setRoutingSaving(false);
                }
            }, [reload, report]);
            const test = useCallback(async () => {
                setBusy('test');
                setNotice(null);
                try {
                    const result = await getRoute('/test');
                    const lines = (result.steps ?? []).map((step) => `${step.ok ? '✓' : '✗'} ${step.step}：${step.detail}`);
                    setNotice({ kind: result.warning ? 'warn' : result.ok ? 'success' : 'error', text: lines.join('\n') || t('diag.none'), pre: true });
                    await onChanged();
                }
                catch (error) {
                    setNotice({ kind: 'error', text: error.message });
                }
                finally {
                    setBusy(null);
                }
            }, [onChanged]);
            const checkAllAccounts = async () => {
                setBusy('check-all');
                setNotice(null);
                try {
                    const result = await postRoute('/accounts/check-all', {});
                    if (!result.ok || !Array.isArray(result.accounts))
                        throw new Error(result.error ?? t('common.retry'));
                    report(accountCheckNotice(result.accounts));
                    await reload();
                }
                catch (error) {
                    report({ kind: 'error', text: error.message });
                }
                finally {
                    setBusy(null);
                }
            };
            const accounts = pool?.accounts ?? [];
            const external = resolvedAccount?.ok && !accounts.length
                ? resolvedAccount.source === 'env' ? t('start.env') : resolvedAccount.source === 'codearts' ? t('start.desktop') : null
                : null;
            return h('div', { className: 'dcad-page' }, h(AccountFeedback, { notice }), (external || (notice?.setup && accounts.length > 0)) ? h(StartChat, { models, close, navigate, external }) : null, external ? h(CreditAlerts, { accounts: [resolvedAccount], threshold, external }) : null, accounts.length > 0 ? h(CodeArtsAccountPool, {
                pool, resolvedAccount, threshold,
                rowAction: checkin.running?.id ? checkin.running : rowAction,
                rowNotice,
                // The pool takes the raw kind, not a collapsed boolean: the check-in
                // button must know whether IT is the one running so it can show
                // 「签到中…」 — a boolean cannot express that.
                busy: busy ?? (checkin.running && !checkin.running.id ? 'checkin' : null),
                dailyCheckinEnabled,
                dailyCheckinSaving,
                routingPreferences, routingSaving, onRoutingChange: changeRouting,
                onActivate: activate,
                onRename: rename,
                onRemove: remove,
                onCheckAll: checkAllAccounts,
                onCheckinAll: () => runCheckin(),
                onRetryCheckin: runCheckin,
                onTest: accounts.length > 0 && !credential?.error ? test : null,
                onDailyCheckinChange: changeDailyCheckin,
                onUpdateCredentials: (account) => setUpdateTarget({ ...account }),
            }) : null, h(AccountTools, {
                onChanged, onResult: next => report({ ...next, setup: next.kind === 'success' && !accounts.length }),
                hasAccounts: pool ? accounts.length > 0 : null, updateTarget, external,
                onExport: () => setExportRows(accounts), exportBusy: busy === 'export',
                disabled: busy !== null || rowAction !== null || !!checkin.running || dailyCheckinSaving || routingSaving,
            }), exportRows ? h(ExportConfirmation, { accounts: exportRows, cancel: () => setExportRows(null), confirm: doExport }) : null);
        }
        function FeatureNotice({ notice }) {
            if (!notice)
                return null;
            return h('p', { className: `dcad-msg dcad-msg-${notice.kind === 'error' ? 'error' : notice.kind === 'warn' ? 'warn' : 'ok'}`, role: notice.kind === 'error' ? 'alert' : 'status' }, notice.text);
        }
        // ── models tab ─────────────────────────────────────────────────────────
        // Matches MAX_CONTEXT_WINDOW on the server. Larger upstream windows
        // remain available by restoring the default.
        const MAX_CONTEXT_OVERRIDE = 2097152;
        const CONTEXT_OPTIONS = [
            [131072, '128K'], [204800, '200K'],
            [262144, '256K'], [524288, '512K'], [1048576, '1M'], [MAX_CONTEXT_OVERRIDE, '2M'],
        ];
        function modelContextLimit(model) {
            const limit = model.defaults?.context ?? model.context;
            return Number.isSafeInteger(limit) && limit > 0 ? limit : null;
        }
        function modelContextMinimum(model) {
            return model.minContextWindow ?? 131072;
        }
        /** The same context choice is displayed, saved, and sent for a test. */
        function normalizeModelOverride(model, draft) {
            const override = { ...model.overrides, ...draft };
            const limit = modelContextLimit(model);
            if (override.context !== null && override.context !== undefined &&
                (!Number.isSafeInteger(override.context) || override.context < modelContextMinimum(model) || limit === null || override.context > Math.min(limit, MAX_CONTEXT_OVERRIDE))) {
                override.context = null;
            }
            return override;
        }
        function modelTestConfigurationKey(model, override) {
            return JSON.stringify([model.id, model.testRevision, override, model.declaredImages, model.supportsImages, model.strengths, model.context,
                model.maxOutput, model.defaultStrength, model.declaredStrengths, model.declaredDefaultStrength,
                model.allowOff, modelContextLimit(model), modelContextMinimum(model)]);
        }
        function validCounts(counts) {
            const { total, enabled, compatible } = counts ?? {};
            return [total, enabled, compatible].every(n => Number.isSafeInteger(n) && n >= 0)
                && compatible <= enabled && enabled <= total;
        }
        // OfficeAce and older CodeArts servers return a full catalog even for a summary.
        function catalogCounts(value) {
            if (validCounts(value?.counts))
                return value.counts;
            const list = value?.models ?? [];
            const selected = value?.enabledIds == null ? null : new Set(value.enabledIds);
            let enabled = 0, compatible = 0;
            for (const model of list) {
                if (selected && !selected.has(model.id))
                    continue;
                enabled++;
                if (model.compatible ?? modelCompatible(model))
                    compatible++;
            }
            return { total: list.length, enabled, compatible };
        }
        function modelCompatible(model) {
            const limit = modelContextLimit(model);
            return limit === null || limit >= modelContextMinimum(model);
        }
        // Display eligibility is independent of the user's saved checkboxes.
        function useModelTabRows(rows) {
            return useMemo(() => rows?.filter(model => model.displayEnabled !== false && model.compatible !== false && modelCompatible(model)), [rows]);
        }
        function declaresImages(model) {
            return (model.declaredImages ?? model.supportsImages) === true;
        }
        function savedModelSettings(model) {
            return { images: model.supportsImages, allowOff: model.allowOff !== false, defaultStrength: model.defaultStrength, ...model.overrides };
        }
        // Reapply edits only after a successful reload of this exact account.
        // A login or an edit from another settings window starts a fresh draft.
        function rebaseOfficeDraft(edits, models, office) {
            const revision = office.account?.updatedAt;
            if (office.refreshedFrom !== edits.revision || edits.revision == null) {
                return { revision, enabledIds: null, overrides: {} };
            }
            const selected = edits.enabledIds && new Set(edits.enabledIds);
            const enabledIds = selected ? [] : null;
            const overrides = {};
            for (const model of models) {
                if (!modelCompatible(model) || model.compatible === false)
                    continue;
                if (selected?.has(model.id))
                    enabledIds.push(model.id);
                if (!edits.overrides[model.id])
                    continue;
                const patch = { ...edits.overrides[model.id] };
                if (!declaresImages(model))
                    delete patch.images;
                if (model.declaredAllowOff === false)
                    delete patch.allowOff;
                if (!(model.declaredStrengths ?? model.strengths ?? []).includes(patch.defaultStrength))
                    delete patch.defaultStrength;
                if (patch.context != null && normalizeModelOverride(model, patch).context === null)
                    delete patch.context;
                if (Object.keys(patch).length)
                    overrides[model.id] = patch;
            }
            return { revision, enabledIds, overrides };
        }
        async function requestModelTest(body, signal, officeAccount) {
            const result = officeAccount
                ? await postRoute('/officeace/models/test', {
                    id: officeAccount.id, updatedAt: officeAccount.updatedAt, modelId: body.modelId,
                    // An empty preview means all upstream defaults. Omitting the field
                    // would ask the service to reuse the saved overrides.
                    overrides: body.overrides,
                }, { signal })
                : await postRoute('/models/test', body, { signal });
            if (typeof result.ok !== 'boolean')
                throw new Error(t('models.testInvalid'));
            const error = typeof result.error === 'string' ? result.error.replace(/\s+/g, ' ').trim().slice(0, 100) : undefined;
            return {
                ok: result.ok && !error,
                elapsedMs: Number.isFinite(result.elapsedMs) ? Math.max(0, Math.round(result.elapsedMs)) : 0,
                error,
            };
        }
        function modelTestSummary(result) {
            const seconds = (Math.max(0, result.elapsedMs) / 1000).toFixed(2);
            const summary = t(result.ok ? 'models.testSuccess' : 'models.testFailed').replace('{seconds}', seconds);
            return !result.ok && result.error ? `${summary} · ${result.error}` : summary;
        }
        function CatalogChanges({ changes }) {
            if (!changes?.hasChanges)
                return null;
            const added = changes.added ?? [], removed = changes.removed ?? [], changed = changes.changed ?? [];
            const value = item => item === null || item === undefined ? '—' : typeof item === 'boolean' ? t(item ? 'changes.yes' : 'changes.no') : Array.isArray(item) ? item.join(' / ') || '—' : String(item);
            return h('details', { className: 'dcad-details dcad-catalog-changes' }, h('summary', null, t('changes.title').replace('{added}', String(added.length)).replace('{removed}', String(removed.length)).replace('{changed}', String(changed.length)), changes.at ? ` · ${formatTime(changes.at)}` : ''), h('div', { className: 'dcad-details-body' }, h('p', { className: 'dcad-hint' }, t('changes.hint')), ...added.map(model => h('p', { key: `add:${model.id}`, className: 'dcad-catalog-change' }, `${t('changes.added')} · ${model.name}`)), ...removed.map(model => h('p', { key: `remove:${model.id}`, className: 'dcad-catalog-change' }, `${t('changes.removed')} · ${model.name}`)), ...changed.map(model => h('div', { key: `change:${model.id}`, className: 'dcad-catalog-change' }, h('b', null, model.name), ...(model.fields ?? []).map(field => h('p', { key: field.field, className: 'dcad-hint' }, `${t(`changes.${field.field}`)}：${value(field.before)} → ${value(field.after)}`))))));
        }
        /** Keep the reviewed selection stable across catalog polling. */
        function BatchTestPreview({ preview, stale, onClose, onStart }) {
            const titleId = React.useId();
            const [all, setAll] = useState(!preview.filtered);
            const dialog = useModalDialog();
            const targets = all ? preview.targets : preview.filtered;
            const blocked = stale || !targets.length;
            return h('dialog', {
                ref: dialog, className: 'dcad-account-name-dialog dcad-model-preview', 'aria-modal': true, 'aria-labelledby': titleId,
                onCancel: event => { event.preventDefault(); event.stopPropagation(); onClose(); },
                onKeyDown: event => { if (event.key === 'Escape')
                    event.stopPropagation(); },
            }, h('div', { className: 'dcad-account-name-form' }, h('h3', { className: 'dcad-account-name-title', id: titleId }, t(preview.retry ? 'cap.retry' : 'cap.choose')), h('p', { className: 'dcad-hint' }, `${t('cap.account')} · ${preview.account}`), h('div', { className: 'dcad-details-body' }, preview.filtered ? h('div', { className: 'dcad-row' }, ...[false, true].map(value => h('label', { key: String(value), className: 'dcad-row' }, h('input', { type: 'radio', name: titleId, checked: all === value, onChange: () => setAll(value) }), `${t(value ? 'cap.all' : 'cap.filtered')} (${(value ? preview.targets : preview.filtered).length})`))) : h('strong', null, `${t(preview.retry ? 'cap.failed' : 'cap.all')} (${targets.length})`), h('ul', { className: 'dcad-model-preview-list' }, ...targets.map(model => h('li', { key: model.id }, h('span', { title: model.id }, model.name), model.ratio ? h('span', { className: 'dcad-num' }, model.ratio) : null)))), preview.dirty ? h('p', { className: 'dcad-hint' }, t('cap.draft')) : null, h('div', { role: 'status', 'aria-live': 'polite', className: 'dcad-msg dcad-msg-warn' }, stale ? t('cap.confirmChanged') : !targets.length ? t('cap.empty')
                : t('cap.requestCount').replace('{count}', String(targets.length))), h('div', { className: 'dcad-account-name-actions' }, h('button', { className: 'dcad-btn', type: 'button', onClick: onClose }, t('pool.cancel')), h('button', { className: 'dcad-btn dcad-btn-primary', type: 'button', disabled: blocked,
                onClick: () => !blocked && onStart(targets) }, t('cap.start')))));
        }
        function ModelToolbar({ hasRatio, disabled = false, query, setQuery, filter, setFilter, sort, setSort, imagesOnly, setImagesOnly, reasoningOnly, setReasoningOnly }) {
            const sorts = [['default', 'models.sortDefault'], ['ratio', 'models.sortRatio'], ['name', 'models.sortName']];
            return h(React.Fragment, null, h('div', { className: 'dcad-toolbar' }, h('input', {
                type: 'search', className: 'dcad-input dcad-search', value: query, disabled,
                placeholder: t('models.search'), 'aria-label': t('models.search'),
                onChange: (event) => setQuery(event.target.value),
            }), h('div', { className: 'dcad-filter-group', role: 'group', 'aria-label': t('models.title') }, ...[['all', 'models.all'], ['enabled', 'models.enabledOnly']].map(([value, key]) => h('button', { type: 'button', key: value, className: 'dcad-filter', disabled,
                'aria-pressed': filter === value, onClick: () => setFilter(value),
            }, t(key)))), h('select', { className: 'dcad-input dcad-sort', value: sort, disabled, 'aria-label': t('models.sort'),
                onChange: (event) => setSort(event.target.value),
            }, ...sorts.map(([value, key]) => h('option', { key: value, value, disabled: value === 'ratio' && !hasRatio }, t(key))))), h('div', { className: 'dcad-capability-filters' }, h('label', { className: 'dcad-row' }, h('input', { type: 'checkbox', disabled, checked: imagesOnly, onChange: (event) => setImagesOnly(event.target.checked) }), t('models.imagesOnly')), h('label', { className: 'dcad-row' }, h('input', { type: 'checkbox', disabled, checked: reasoningOnly, onChange: (event) => setReasoningOnly(event.target.checked) }), t('models.reasoningOnly')), !disabled ? h('span', { className: 'dcad-hint' }, t('models.testHint')) : null));
        }
        // Preserve search, drafts and cancellation ownership after the first visit.
        // Opening the account page alone should never build a hidden model table.
        function ModelsTab(props) {
            const [visited, setVisited] = useState(props.active);
            useEffect(() => { if (props.active)
                setVisited(true); }, [props.active]);
            return props.active || visited ? h(ModelEditor, props) : null;
        }
        function ModelEditor({ models, available, onRefresh, onSaved, active, accountLabel, draftStore, office }) {
            const scope = models?.scope ?? null;
            const setup = office?.setup;
            const disconnected = !!office?.unavailable || !!setup;
            const externalBusy = disconnected || !!office?.busy;
            const readOnly = office?.account?.kind === 'host';
            const catalog = office ? models.models : models;
            const account = accountLabel || t('cap.current');
            const fallback = models.source === 'fallback';
            const nativeVerifying = office?.account?.kind === 'native' && models.loading === true;
            const resolving = models.loading === true && (scope === null || fallback || nativeVerifying);
            const noCredentials = !resolving && models.scope === null && models.testSource === null;
            const unidentified = models.testSource === null || (models.testSource === 'file' && (!models.testAccountId || !accountLabel?.trim()));
            const [conflictedCatalog, setConflictedCatalog] = useState(null);
            const testingBlocked = externalBusy || resolving || noCredentials || unidentified || conflictedCatalog === catalog;
            const testPrincipal = JSON.stringify([scope, models.testSource, models.testAccountId, office?.account?.updatedAt]);
            const cached = draftStore?.current.get(scope);
            const draft = !office || cached?.revision === office.account?.updatedAt ? cached : undefined;
            // The built-in roster cannot represent a draft from the full catalog.
            const incomplete = fallback && (models.selectionIncomplete || draft?.fromCatalog);
            const editingBlocked = externalBusy || resolving || incomplete || models.selectionNeedsAccount === true;
            const [busy, setBusy] = useState(null);
            const [preview, setPreview] = useState(null);
            const [pageSize, setPageSize] = useState(50);
            const [query, setQuery] = useState('');
            const [filter, setFilter] = useState('all');
            const [sort, setSort] = useState('default');
            const [imagesOnly, setImagesOnly] = useState(false);
            const [reasoningOnly, setReasoningOnly] = useState(false);
            // If a conflict switched accounts the previous panel was unmounted.
            const [notice, setNotice] = useState(office?.initialNotice ?? null);
            /** Local draft: null means "no unsaved edits". */
            const revision = office?.account?.updatedAt;
            const [edits, setEdits] = useState(() => ({ revision, enabledIds: draft?.enabledIds ?? null, overrides: draft?.overrides ?? {},
                start: draft?.start }));
            const currentEdits = revision === edits.revision ? edits : { ...rebaseOfficeDraft(edits, models.models, office), start: undefined };
            if (currentEdits !== edits)
                setEdits(currentEdits);
            const { enabledIds, overrides } = currentEdits;
            const [testResults, setTestResults] = useState({});
            const [batch, setBatch] = useState(null);
            const testRequest = useRef(null);
            const currentTestConfiguration = useRef(null);
            const runningConfiguration = useRef(null);
            const testView = useRef({ active, generation: 0 });
            if (testView.current.active !== active) {
                testView.current = { active, generation: testView.current.generation + 1 };
            }
            // Full-form saves must retain selections and overrides on hidden rows.
            const list = models.models;
            const hasRatio = useMemo(() => available.some(model => !!model.ratio), [available]);
            useEffect(() => { if (sort === 'ratio' && !hasRatio)
                setSort('default'); }, [sort, hasRatio]);
            const selectionIsDefault = models?.enabledIds === null || models?.enabledIds === undefined;
            // Keep the roster stable across progress ticks, searches and other panels'
            // polls. A per-model option edit does not change the set of enabled IDs.
            const savedIds = useMemo(() => selectionIsDefault ? null : new Set(models.enabledIds), [models.enabledIds]);
            const selected = useMemo(() => enabledIds === null ? savedIds : new Set(enabledIds), [enabledIds, savedIds]);
            const isEnabled = useCallback((id) => selected === null || selected.has(id), [selected]);
            const byId = useMemo(() => new Map(available.map(model => [model.id, model])), [available]);
            const testableModels = useMemo(() => available.filter(model => isEnabled(model.id)), [available, isEnabled]);
            const { selectedIds, toggled, chatCount } = useMemo(() => {
                const selectedIds = [], toggled = new Set();
                let chatCount = 0;
                for (const model of list) {
                    const saved = savedIds === null || savedIds.has(model.id);
                    const enabled = byId.has(model.id) ? isEnabled(model.id) : saved;
                    if (enabled !== saved)
                        toggled.add(model.id);
                    if (!enabled)
                        continue;
                    selectedIds.push(model.id);
                    // CodeArts can still route a saved model hidden from the editor.
                    if (model.compatible !== false && modelCompatible(model))
                        chatCount++;
                }
                return { selectedIds, toggled, chatCount };
            }, [list, isEnabled, savedIds, byId]);
            const changedIds = useMemo(() => {
                const changes = new Set(toggled);
                for (const [id, patch] of Object.entries(overrides)) {
                    const model = byId.get(id);
                    if (!model)
                        continue;
                    const saved = savedModelSettings(model);
                    if (Object.entries(patch).some(([key, value]) => (value ?? undefined) !== (saved[key] ?? undefined)))
                        changes.add(id);
                }
                return changes;
            }, [byId, toggled, overrides]);
            // Keep the initial revision until discard, acknowledgement or explicit review.
            // A background GET may change the rows, but cannot grant a stale form write access.
            const start = currentEdits.start;
            const snapshot = () => ({ selectionRevision: models.selectionRevision, catalogRevision: models.catalogRevision,
                toggles: new Map() });
            const staleDraft = !office && !!start && (start.selectionRevision !== models.selectionRevision || start.catalogRevision !== models.catalogRevision);
            const dirty = changedIds.size > 0 || staleDraft;
            const [saveConflict, setSaveConflict] = useState(false);
            const reviewDraft = () => {
                if (!start || busy !== null || editingBlocked)
                    return;
                const missing = new Set([...start.toggles.keys(), ...Object.keys(overrides)].filter(id => !byId.has(id)));
                if (missing.size && !window.confirm(t('models.hiddenDraft').replace('{count}', String(missing.size))))
                    return;
                const latest = snapshot();
                const ids = new Set(savedIds ?? list.map(model => model.id));
                for (const [id, enabled] of start.toggles) {
                    if (!byId.has(id) || enabled === ids.has(id))
                        continue;
                    latest.toggles.set(id, enabled);
                    if (enabled)
                        ids.add(id);
                    else
                        ids.delete(id);
                }
                setEdits({ ...currentEdits, start: latest, enabledIds: latest.toggles.size ? [...ids] : null,
                    overrides: Object.fromEntries(Object.entries(overrides).filter(([id]) => byId.has(id))) });
                setSaveConflict(false);
                setNotice({ kind: 'warn', text: t('models.reviewed') });
            };
            useEffect(() => {
                if (!draftStore || editingBlocked)
                    return;
                if (dirty)
                    draftStore.current.set(scope, { enabledIds, overrides, start, fromCatalog: !fallback, revision: office?.account?.updatedAt });
                else
                    draftStore.current.delete(scope);
                if (!dirty && start)
                    setEdits(current => ({ ...current, start: undefined, enabledIds: null, overrides: {} }));
            }, [draftStore, scope, dirty, enabledIds, overrides, start, editingBlocked, fallback, office?.account?.updatedAt]);
            useEffect(() => setPageSize(50), [query, filter, sort, imagesOnly, reasoningOnly]);
            const selectedCount = testableModels.length;
            const selectionBlocksSave = !office && chatCount === 0;
            // A preview or a test freezes the reviewed price, name and capabilities.
            // Avoid serializing thousands of rows while only browsing or editing.
            const testConfiguration = useMemo(() => {
                let key;
                return () => key ??= JSON.stringify([testPrincipal, testingBlocked, available.map(model => [isEnabled(model.id), model.name, model.ratio, modelTestConfigurationKey(model, normalizeModelOverride(model, overrides[model.id]))])]);
            }, [testPrincipal, testingBlocked, available, isEnabled, overrides]);
            currentTestConfiguration.current = testConfiguration;
            const stopTests = () => {
                testRequest.current?.abort();
                testRequest.current = null;
                runningConfiguration.current = null;
                setBusy(null);
                setBatch(current => current?.running ? { ...current, running: false, stopped: true } : current);
            };
            useEffect(() => {
                if (testRequest.current && runningConfiguration.current !== testConfiguration())
                    stopTests();
                setBatch(current => current && !current.running && !current.stopped && current.configuration !== testConfiguration()
                    && (!office || current.testPrincipal !== testPrincipal) ? null : current);
            }, [testConfiguration]);
            useEffect(() => {
                if (!active) {
                    if (testRequest.current)
                        stopTests();
                    setPreview(null);
                }
            }, [active]);
            useEffect(() => () => { testRequest.current?.abort(); testRequest.current = null; runningConfiguration.current = null; }, []);
            const runTests = async (targets, isBatch = false) => {
                if (!active || testingBlocked || testRequest.current || busy !== null || !targets.length)
                    return;
                const reviewedAccount = models.testSource
                    ? { source: models.testSource, accountId: models.testAccountId ?? null } : undefined;
                const snapshots = targets.map(model => {
                    const override = normalizeModelOverride(model, overrides[model.id]);
                    return {
                        configurationKey: modelTestConfigurationKey(model, override),
                        body: {
                            modelId: model.id, overrides: override, scope: models.scope, reviewedAccount,
                            reviewedModel: { name: model.name, ratio: model.ratio ?? null, revision: model.testRevision },
                        },
                    };
                });
                const controller = new AbortController();
                const configuration = testConfiguration();
                runningConfiguration.current = configuration;
                const viewGeneration = testView.current.generation;
                const isCurrent = () => testRequest.current === controller && !controller.signal.aborted &&
                    currentTestConfiguration.current() === configuration &&
                    testView.current.active && testView.current.generation === viewGeneration;
                testRequest.current = controller;
                // An interrupted request may still use credits.
                office?.onTestStart();
                setNotice(null);
                setBatch(isBatch ? { running: true, stopped: false, completed: 0, total: snapshots.length, failures: [], configuration, testPrincipal } : null);
                try {
                    for (const [index, { body, configurationKey }] of snapshots.entries()) {
                        if (!isCurrent())
                            return;
                        const { modelId } = body;
                        setBusy(`test:${modelId}`);
                        setTestResults(current => ({ ...current, [modelId]: undefined }));
                        const startedAt = Date.now();
                        let outcome;
                        try {
                            outcome = await requestModelTest(body, controller.signal, office?.account);
                            if (!isCurrent())
                                return;
                            if (!office)
                                creditsChanged();
                        }
                        catch (error) {
                            if (!isCurrent())
                                return;
                            if (error?.status === 409) {
                                // The confirmation is invalid for the whole run. A fresh
                                // preview must never reuse the failed subset from this one.
                                stopTests();
                                setConflictedCatalog(catalog);
                                setNotice({ kind: 'warn', text: t(office ? 'office.conflict' : 'cap.conflict') });
                                if (office) {
                                    const reloaded = await onRefresh();
                                    if (reloaded?.ok === false)
                                        setNotice({ kind: 'warn', text: t('office.reloadFailed') });
                                }
                                else
                                    void onRefresh();
                                return;
                            }
                            outcome = { ok: false, error: String(error.message).replace(/\s+/g, ' ').slice(0, 100), elapsedMs: Math.max(0, Date.now() - startedAt) };
                        }
                        const result = { ...outcome, testedAt: Date.now(), testPrincipal, configurationKey };
                        setTestResults(current => ({ ...current, [modelId]: result }));
                        if (isBatch)
                            setBatch(current => ({
                                ...current, completed: index + 1,
                                failures: outcome.ok ? current.failures : [...current.failures, { model: targets[index], error: outcome.error }],
                            }));
                    }
                    if (isBatch && isCurrent())
                        setBatch(current => ({ ...current, running: false }));
                }
                finally {
                    if (testRequest.current === controller) {
                        // A catalog render may invalidate this run before its passive
                        // cleanup effect runs. Finish cancellation while we still own
                        // the request, so that effect cannot miss a running batch.
                        if (!isCurrent())
                            stopTests();
                        else {
                            testRequest.current = null;
                            runningConfiguration.current = null;
                            setBusy(null);
                        }
                    }
                    office?.onTestEnd?.();
                    if (office?.account?.kind === 'native' && !controller.signal.aborted && testView.current.active) {
                        void office.onTestComplete();
                    }
                }
            };
            const normalizedQuery = query.trim().toLowerCase();
            const visibleModels = useMemo(() => {
                const visibleModels = available.filter((model) => (filter !== 'enabled' || isEnabled(model.id)) &&
                    (!imagesOnly || declaresImages(model)) &&
                    (!reasoningOnly || (model.declaredStrengths ?? model.strengths)?.length > 0) &&
                    (!normalizedQuery || `${model.name} ${model.id}`.toLowerCase().includes(normalizedQuery)));
                if (sort === 'ratio') {
                    const ratioOf = (model) => {
                        const value = Number.parseFloat(String(model.ratio ?? '').trim().replace(/^x/i, ''));
                        return Number.isFinite(value) ? value : Infinity;
                    };
                    visibleModels.sort((left, right) => ratioOf(left) - ratioOf(right));
                }
                else if (sort === 'name') {
                    visibleModels.sort((left, right) => left.name.localeCompare(right.name));
                }
                return visibleModels;
            }, [available, filter, imagesOnly, reasoningOnly, normalizedQuery, isEnabled, sort]);
            const toggle = useCallback((id, next) => {
                setNotice(null);
                setEdits((current) => {
                    const base = current.enabledIds ?? (selectionIsDefault ? list.map((m) => m.id) : (models?.enabledIds ?? []));
                    const newSelection = new Set(base);
                    if (next)
                        newSelection.add(id);
                    else
                        newSelection.delete(id);
                    const ids = [...newSelection];
                    const reverted = savedIds === null
                        ? ids.length === list.length && list.every(model => newSelection.has(model.id))
                        : ids.length === savedIds.size && ids.every(entry => savedIds.has(entry));
                    // A poll can reverse a checkbox after the draft was opened. Record the
                    // explicit change against the value saved when that checkbox was edited.
                    const start = office ? undefined : current.start ?? snapshot();
                    const toggles = new Map(start?.toggles);
                    if (next === (savedIds === null || savedIds.has(id)))
                        toggles.delete(id);
                    else
                        toggles.set(id, next);
                    return { ...current, start: start && { ...start, toggles }, enabledIds: reverted && !staleDraft ? null : ids };
                });
            }, [list, models, selectionIsDefault, savedIds, staleDraft, office]);
            const setOverride = useCallback((model, patch) => {
                const id = model.id;
                setNotice(null);
                setTestResults((current) => {
                    const next = { ...current };
                    delete next[id];
                    return next;
                });
                setEdits(current => {
                    const changes = { ...current.overrides[id], ...patch };
                    // Reverted controls must follow the next catalog's defaults, even
                    // when a different control on this same model is still unsaved.
                    const saved = savedModelSettings(model);
                    for (const key of Object.keys(changes)) {
                        if ((changes[key] ?? undefined) === (saved[key] ?? undefined))
                            delete changes[key];
                    }
                    const overrides = { ...current.overrides, [id]: changes };
                    if (!Object.keys(changes).length)
                        delete overrides[id];
                    return { ...current, start: office ? undefined : current.start ?? snapshot(), overrides };
                });
            }, [models, office]);
            const save = useCallback(async () => {
                if (editingBlocked || selectionBlocksSave || busy !== null)
                    return;
                if (!office && !models.selectionRevision) {
                    setNotice({ kind: 'warn', text: t('models.versionMissing') });
                    return;
                }
                setBusy('save');
                setNotice(null);
                try {
                    const payload = {
                        scope: models?.scope,
                        selectionRevision: start?.selectionRevision ?? models.selectionRevision,
                        catalogRevision: start?.catalogRevision ?? models.catalogRevision,
                        // Send the exact CodeArts IDs the editor reviewed. The independent
                        // OfficeAce route retains its native default-selection representation.
                        enabledIds: !office ? selectedIds : enabledIds === null
                            ? (selectionIsDefault || models.selectionIsDefault ? null : (models?.enabledIds ?? []))
                            : selectedIds.length === list.length
                                ? null
                                : selectedIds,
                        overrides: Object.fromEntries(list.map((model) => [model.id, normalizeModelOverride(model, byId.has(model.id) ? overrides[model.id] : undefined)])
                            .filter(([, override]) => Object.keys(override).length > 0)),
                    };
                    const withdrawn = !office && !staleDraft && models.withdrawn;
                    if (withdrawn && (selectedIds.length + withdrawn.enabled > withdrawn.limit ||
                        Object.keys(payload.overrides).length + withdrawn.overrides > withdrawn.limit)) {
                        const ask = t('models.discardWithdrawn').replace('{limit}', String(withdrawn.limit)).replace('{count}', String(withdrawn.total));
                        if (!window.confirm(ask))
                            return;
                        Object.assign(payload, { discardWithdrawn: true });
                    }
                    const result = office
                        ? await office.run('/models/select', {
                            id: office.account.id, updatedAt: office.account.updatedAt,
                            enabledIds: payload.enabledIds, overrides: payload.overrides,
                        })
                        : await postRoute('/models/select', payload);
                    // NOT just `result.ok`: a mis-routed request can land on a read route
                    // that also answers `ok: true`, which makes a save look successful
                    // while nothing was written. The acknowledgement carries the counts.
                    if (result?.ok && (office ? Array.isArray(result.models) : typeof result.enabled === 'number')) {
                        const reloaded = office ? true : await onSaved();
                        if (reloaded) {
                            setSaveConflict(false);
                            setEdits(current => ({ ...current, start: undefined, enabledIds: null, overrides: {} }));
                        }
                        setNotice(reloaded
                            ? { kind: 'success', text: t('models.saved') }
                            : { kind: 'error', text: t('models.savedReloadFailed') });
                    }
                    else {
                        setNotice({ kind: 'error', text: result?.error ?? t('models.saveFailed') });
                    }
                }
                catch (error) {
                    if (!office && error?.status === 409) {
                        setSaveConflict(true);
                        await onRefresh();
                    }
                    else
                        setNotice({ kind: 'error', text: `${t('models.saveFailed')}：${error.message}` });
                }
                finally {
                    setBusy(null);
                }
            }, [enabledIds, overrides, start, list, byId, models, onSaved, onRefresh, selectedIds, selectionIsDefault, selectionBlocksSave, staleDraft, busy, editingBlocked, office]);
            const discard = useCallback(() => {
                setSaveConflict(false);
                setEdits(current => ({ ...current, start: undefined, enabledIds: null, overrides: {} }));
                setTestResults({});
                setBatch(null);
                setNotice(null);
            }, []);
            const refresh = useCallback(async () => {
                setBusy('refresh');
                try {
                    const result = office ? await office.run('/refresh', { id: office.account.id, updatedAt: office.account.updatedAt }) : await getRoute('/refresh');
                    const reloaded = office ? result?.ok : await onRefresh();
                    setNotice(result?.ok && reloaded
                        ? { kind: 'success', text: t('models.refreshed') }
                        : { kind: 'error', text: result?.error ?? t('models.refreshFailed') });
                }
                catch (error) {
                    setNotice({ kind: 'error', text: `${t('models.refreshFailed')}：${error.message}` });
                }
                finally {
                    setBusy(null);
                }
            }, [onRefresh, office]);
            const source = catalogSourceLabel(models.source);
            const filtered = useMemo(() => normalizedQuery || imagesOnly || reasoningOnly
                ? visibleModels.filter(model => isEnabled(model.id)) : null, [visibleModels, isEnabled, normalizedQuery, imagesOnly, reasoningOnly]);
            const openPreview = options => setPreview({ ...options, dirty, account, configuration: testConfiguration() });
            const stalePreview = preview && (preview.account !== account || preview.configuration !== testConfiguration());
            const retryTargets = batch?.failures.map(item => byId.get(item.model.id)).filter(Boolean) ?? [];
            const canRetry = !batch?.running && !batch?.stopped && retryTargets.length && !testingBlocked
                && (office ? batch.testPrincipal === testPrincipal : batch.configuration === testConfiguration());
            return h('div', { className: 'dcad-page dcad-model-page' }, h('div', { className: 'dcad-pool-card-head' }, h('div', null, h('h2', { className: 'dcad-title' }, t('models.title'), dirty ? h('span', { className: 'dcad-dirty' }, t('models.dirty')) : null)), h('div', { className: 'dcad-pool-actions-group' }, models.source !== 'gateway' ? h('span', { className: 'dcad-pool-tag' }, source) : null, h('button', { type: 'button', className: 'dcad-btn', disabled: testingBlocked || busy !== null || testableModels.length === 0,
                'aria-haspopup': 'dialog', onClick: () => openPreview({ targets: testableModels, filtered }) }, t('cap.batch')), h('button', { type: 'button', className: 'dcad-btn', onClick: refresh, disabled: externalBusy || busy !== null || nativeVerifying }, busy === 'refresh' ? t(office?.account?.kind === 'native' ? 'office.modelsLoading' : 'account.refreshing') : t('models.refresh')))), h('div', { className: 'dcad-catalog-meta' }, !setup ? h('span', null, resolving ? t(nativeVerifying ? 'office.modelsLoading' : 'start.syncing') : noCredentials ? t('cap.unverified')
                : unidentified ? t('cap.accountUnknown') : `${t('cap.account')} · ${account}`) : null, h('span', null, t('models.selectedCount').replace('{enabled}', selectedCount).replace('{total}', available.length)), h('span', null, models.providerEnabled === false ? t('start.disabled') :
                t(dirty ? 'models.afterSave' : 'models.chatCount').replace('{count}', String(disconnected ? 0 : chatCount))), h('span', null, `${t('models.refreshedAt')}：${formatTime(models?.refreshedAt)}`)), preview && active ? h(BatchTestPreview, {
                preview, stale: stalePreview, onClose: () => setPreview(null),
                onStart: targets => {
                    if (stalePreview)
                        return;
                    setPreview(null);
                    return runTests(targets, true);
                },
            }) : null, batch ? h('div', { className: 'dcad-model-batch', 'aria-label': t('cap.batch'), 'aria-busy': batch.running }, h('span', { className: 'dcad-hint', role: 'status', 'aria-live': 'polite' }, `${batch.stopped ? t('cap.batchStopped') + ' · ' : ''}${t('cap.batchProgress').replace('{completed}', String(batch.completed)).replace('{total}', String(batch.total))}`), h('span', null, t('cap.counts').replace('{passed}', String(batch.completed - batch.failures.length)).replace('{failed}', String(batch.failures.length))), batch.running ? h('button', { type: 'button', className: 'dcad-btn', onClick: stopTests }, t('cap.stop')) : null, canRetry ? h('button', { type: 'button', className: 'dcad-btn', 'aria-haspopup': 'dialog', disabled: busy !== null,
                onClick: () => openPreview({ targets: retryTargets, retry: true }) }, t('cap.retry')) : null, batch.failures.length ? h('details', { className: 'dcad-details' }, h('summary', null, t('cap.failures')), h('ul', { className: 'dcad-model-preview-list' }, ...batch.failures.map(({ model, error }) => h('li', { key: model.id }, h('b', null, model.name), error || t('cap.failed'))))) : null) : null, !office && (models.baselineAdopted || models.baselinePending) ? h('p', { className: 'dcad-hint' }, t(models.baselinePending ? 'models.baselinePending' : 'models.baseline')) : null, h(CatalogChanges, { changes: models.changes }), h(ModelToolbar, { hasRatio, disabled: !!setup, query, setQuery, filter, setFilter, sort, setSort, imagesOnly, setImagesOnly, reasoningOnly, setReasoningOnly }), h('details', { className: 'dcad-details' }, h('summary', null, t('models.about')), h('div', { className: 'dcad-details-body' }, h('p', { className: 'dcad-hint' }, t(readOnly ? 'office.hostSettings' : 'models.saveHint')), h('p', { className: 'dcad-hint' }, t('models.contextHint')), h('p', { className: 'dcad-hint' }, t(office?.account?.kind === 'native' ? 'office.modelsHint' : 'models.hint')), h('p', { className: 'dcad-hint' }, t('models.pickerHint').replace('{group}', office ? t('channel.officeace') : '码果驿站 Maguo Dock'), fallback ? ' ' + t('models.pickerFallback') : null))), models?.error ? h('p', { className: 'dcad-msg dcad-msg-warn' }, models.error) : null, h('div', { className: 'dcad-models' }, setup ? h('div', { className: 'dcad-empty', role: 'status' }, h('p', { className: 'dcad-hint' }, setup.message), h('button', { type: 'button', className: 'dcad-btn', onClick: setup.manage }, t('diag.account'))) : available.length === 0
                ? h('p', { className: 'dcad-hint' }, t('models.empty'))
                : visibleModels.length === 0
                    ? h('div', { className: 'dcad-empty', role: 'status' }, h('p', { className: 'dcad-hint' }, t('models.noMatches')), h('button', { type: 'button', className: 'dcad-btn', onClick: () => { setQuery(''); setFilter('all'); setImagesOnly(false); setReasoningOnly(false); } }, t('models.clearFilters')))
                    : h(React.Fragment, null, ...visibleModels.slice(0, pageSize).map((model) => {
                        const on = isEnabled(model.id);
                        const override = normalizeModelOverride(model, overrides[model.id]);
                        const images = typeof override.images === 'boolean' ? override.images : model.supportsImages;
                        const declaredImages = declaresImages(model);
                        const imageHint = t(declaredImages ? 'models.imageDeclared' : 'models.imageUnknown');
                        const declaredStrengths = model.declaredStrengths ?? model.strengths ?? [];
                        const allowOff = (override.allowOff ?? model.allowOff) !== false;
                        const strengths = allowOff ? declaredStrengths : declaredStrengths.filter(level => level !== 'off');
                        const requested = override.defaultStrength === 'none' ? 'off' : override.defaultStrength;
                        const preferredStrength = declaredStrengths.includes(requested) ? requested : model.declaredDefaultStrength ?? model.defaultStrength;
                        const defaultStrength = strengths.includes(preferredStrength) ? preferredStrength : strengths[0];
                        const key = modelTestConfigurationKey(model, override);
                        const result = testResults[model.id];
                        const testResult = result?.configurationKey === key && result.testPrincipal === testPrincipal ? result : null;
                        const contextLimit = modelContextLimit(model);
                        const contextChoices = new Map(CONTEXT_OPTIONS.filter(([value]) => contextLimit !== null && value >= modelContextMinimum(model) && value <= contextLimit));
                        if (contextLimit !== null) {
                            if (contextLimit <= MAX_CONTEXT_OVERRIDE && !contextChoices.has(contextLimit))
                                contextChoices.set(contextLimit, formatTokens(contextLimit));
                            if (typeof override.context === 'number' && !contextChoices.has(override.context)) {
                                contextChoices.set(override.context, formatTokens(override.context));
                            }
                        }
                        const contextOptions = [...contextChoices].sort((left, right) => left[0] - right[0]);
                        const promo = model.promo;
                        const promoTone = ['success', 'info', 'warning', 'neutral'].includes(promo?.tone) ? promo.tone : 'neutral';
                        const promoIsHalfPrice = promo?.label === '限时半价' || promo?.labelEn === 'Limited-time half price';
                        const promoLabel = promoIsHalfPrice
                            ? t('models.promo.halfPrice')
                            : isChinese() ? promo?.label : (promo?.labelEn || promo?.label);
                        const promoTitle = promo?.tooltip?.[isChinese() ? 'zh' : 'en'] || promo?.tooltip?.zh || promo?.tooltip?.en || promoLabel;
                        return h('div', { key: model.id, className: `dcad-model${on ? '' : ' dcad-model-off'}`, 'aria-busy': busy === `test:${model.id}` }, h('div', { className: 'dcad-model-head' }, h('div', { className: 'dcad-model-name' }, h('input', {
                            type: 'checkbox',
                            checked: on,
                            'aria-label': model.name,
                            title: model.id,
                            className: 'dcad-model-check',
                            disabled: editingBlocked || busy !== null,
                            onChange: (event) => toggle(model.id, event.target.checked),
                        }), h('b', { title: model.id }, model.name), changedIds.has(model.id) ? h('span', { className: 'dcad-dirty' }, t('models.dirty')) : null, model.ratio
                            ? h('span', { className: 'dcad-model-ratio' }, `x${String(model.ratio).replace(/x$/i, '')}`)
                            : null, promo ? h('span', { className: 'dcad-model-signals' }, h('span', {
                            className: `dcad-model-promo dcad-model-promo-${promoTone}${promoIsHalfPrice ? ' dcad-model-promo-half' : ''}`,
                            style: promoColorStyle(promo.color),
                            title: promoTitle,
                        }, promoLabel)) : null), h('div', { className: 'dcad-model-controls' }, h('label', { className: `dcad-model-flag${images === true ? ' dcad-model-flag-on' : ''}`, title: imageHint }, h('input', {
                            type: 'checkbox',
                            checked: images === true,
                            'aria-description': imageHint,
                            disabled: editingBlocked || readOnly || !on || busy !== null || (!declaredImages && !images),
                            onChange: (event) => setOverride(model, { images: event.target.checked }),
                        }), t('models.images')), declaredStrengths.length
                            ? h('label', { className: `dcad-model-flag${allowOff ? ' dcad-model-flag-on' : ''}` }, h('input', {
                                type: 'checkbox',
                                checked: allowOff,
                                disabled: editingBlocked || readOnly || model.declaredAllowOff === false || !on || busy !== null,
                                onChange: (event) => setOverride(model, { allowOff: event.target.checked }),
                            }), t('models.allowOff'))
                            : null)), h('div', { className: 'dcad-model-details' }, h('div', { className: 'dcad-model-meta' }, h('span', { className: 'dcad-num' }, `${t('models.colContext')} ${formatTokens(override.context ?? contextLimit)}`), h('span', { className: 'dcad-num' }, `${t('models.colOutput')} ${formatTokens(model.maxOutput)}`), strengths.length
                            ? h('label', { className: 'dcad-effort' }, h('span', null, t('models.effort')), h('select', {
                                className: 'dcad-effort-select',
                                value: defaultStrength,
                                disabled: editingBlocked || readOnly || !on || busy !== null,
                                'aria-label': `${t('models.effort')} — ${model.name}`,
                                onChange: (event) => setOverride(model, { defaultStrength: event.target.value }),
                            }, ...strengths.map((level) => h('option', { key: level, value: level }, effortLabel(level)))))
                            : null, !declaredImages && images ? h('span', { className: 'dcad-msg-warn' }, t('models.imageOverride')) : null, declaredImages && !images ? h('span', null, t('models.imageOff')) : null)), h('div', { className: 'dcad-model-tools' }, h('label', { className: 'dcad-model-context' }, h('span', null, t('models.contextLength')), h('select', {
                            className: 'dcad-effort-select',
                            value: override.context ?? '',
                            'aria-label': `${t('models.contextLength')} — ${model.name}`,
                            disabled: editingBlocked || readOnly || busy !== null || contextLimit === null,
                            onChange: (event) => setOverride(model, { context: event.target.value === '' ? null : Number(event.target.value) }),
                        }, h('option', { value: '' }, contextLimit === null ? t('models.contextDefault') : `${t('models.contextDefault')}（${formatTokens(contextLimit)}）`), ...contextOptions.map(([value, label]) => h('option', { key: value, value }, label)))), h('div', { className: 'dcad-model-tests' }, h('button', {
                            type: 'button', className: 'dcad-btn',
                            'aria-label': `${t('models.test')} — ${model.name}`,
                            title: t('models.testHint'),
                            disabled: testingBlocked || busy !== null,
                            onClick: () => runTests([model]),
                        }, busy === `test:${model.id}` ? t('account.testing') : t('models.test')), busy === `test:${model.id}` && !batch?.running ? h('button', { type: 'button', className: 'dcad-btn', 'aria-label': `${t('cap.stop')} — ${model.name}`, onClick: stopTests }, t('cap.stop')) : null)), busy === `test:${model.id}` ? h('p', { className: 'dcad-model-feedback dcad-hint', role: 'status', 'aria-live': 'polite' }, t('account.testing')) : testResult ? h('p', {
                            className: `dcad-model-feedback dcad-msg-${testResult.ok ? 'ok' : 'error'}`,
                            role: testResult.ok ? 'status' : 'alert',
                        }, modelTestSummary(testResult), h('time', { className: 'dcad-model-result-time', dateTime: new Date(testResult.testedAt).toISOString() }, ` · ${formatTime(testResult.testedAt)}`)) : null);
                    }))), visibleModels.length > pageSize ? h('div', { className: 'dcad-model-paging' }, h('button', { type: 'button', className: 'dcad-btn', onClick: () => setPageSize(size => size + 50) }, t('models.showMore')), h('span', { className: 'dcad-hint' }, `${pageSize} / ${visibleModels.length}`)) : null,
            // The action bar is ALWAYS present and merely disabled when there is
            // nothing to save. A bar that appears only once something is dirty moves
            // under the pointer exactly when the user is looking for it.
            h('div', { className: 'dcad-model-actions' }, h('div', { className: 'dcad-save-feedback' }, !office && (saveConflict || staleDraft) ? h('div', { role: 'alert', className: 'dcad-msg-warn' }, t('models.draftConflict'), ' ', h('button', { type: 'button', className: 'dcad-btn dcad-btn-xs', onClick: reviewDraft,
                disabled: editingBlocked || busy !== null || !start }, t('models.checkDraft'))) : null, h('span', { className: 'dcad-save-status', role: 'status', 'aria-live': 'polite' }, busy === 'save' ? t('account.saving') : setup ? t('models.providerUnavailable') : disconnected ? t('office.unavailable') : resolving ? t('start.syncing') : models.selectionNeedsAccount ? t('models.needsAccount')
                : incomplete ? t('models.incomplete')
                    : selectionBlocksSave ? t(selectedIds.length ? 'models.noCompatible' : 'models.needOne')
                        : dirty ? t('models.changedCount').replace('{count}', String(changedIds.size)) : t('models.clean')), h(FeatureNotice, { notice: office?.initialNotice ?? notice })), h('div', { className: 'dcad-model-actions-buttons' }, h('button', {
                type: 'button',
                className: 'dcad-btn',
                disabled: !dirty || editingBlocked || busy !== null,
                onClick: discard,
            }, t('models.discard')), h('button', {
                type: 'button',
                className: 'dcad-btn dcad-btn-primary',
                disabled: !dirty || busy !== null || editingBlocked || selectionBlocksSave,
                onClick: save,
            }, busy === 'save' ? t('account.saving') : t('models.save')))));
        }
        function activityDays(records, category, result) {
            const days = new Map();
            if (!records.length)
                return { days, shown: 0 };
            const localDay = new Intl.DateTimeFormat(isChinese() ? 'zh-CN' : 'en', { dateStyle: 'long' });
            let shown = 0;
            let previous = null;
            for (const entry of records) {
                const matchesResult = result === 'all' || (result === 'issues' ? entry.status !== 'success' : entry.status === result);
                if (!matchesResult || (category !== 'all' && entry.category !== category)) {
                    // A hidden event still interrupts a run of consecutive activities.
                    previous = null;
                    continue;
                }
                shown++;
                const day = localDay.format(entry.at);
                if (previous?.day === day && previous.action === entry.action && previous.status === entry.status &&
                    previous.at - entry.at <= 300_000 && JSON.stringify(previous.details) === JSON.stringify(entry.details)) {
                    previous.times.push(entry.at);
                    continue;
                }
                previous = { ...entry, day, times: [entry.at] };
                if (!days.has(day))
                    days.set(day, []);
                days.get(day).push(previous);
            }
            return { days, shown };
        }
        function activityDetail({ reason, phase, ...counts } = {}) {
            const parts = [];
            if (['credentials', 'network', 'rate_limited', 'insufficient', 'gateway', 'model_disabled', 'unknown'].includes(reason))
                parts.push(t(`health.${reason}`));
            if (phase === 'partial')
                parts.push(t('activity.partial'));
            if (phase === 'before_output')
                parts.push(t('diag.before'));
            if (phase === 'credentials')
                parts.push(t('diag.authPhase'));
            for (const key of ['total', 'attempted', 'enabled', 'available', 'unavailable', 'added', 'updated', 'claimed', 'partial', 'failed', 'skipped']) {
                const count = counts[key];
                if (!Number.isSafeInteger(count) || count < 0)
                    continue;
                if (!count && !['total', 'attempted', 'enabled', 'available'].includes(key))
                    continue;
                parts.push(t(`activity.detail.${key}`).replace('{count}', String(count)));
            }
            return parts.join(' · ');
        }
        function activityTime(at, props) {
            const date = new Date(at);
            return h('time', { ...props, dateTime: date.toISOString(), title: date.toLocaleString() }, date.toTimeString().slice(0, 8));
        }
        function ActivityRow({ entry, onReview }) {
            const { action, at, status, times } = entry;
            const title = t(STRINGS[`activity.action.${action}`] ? `activity.action.${action}` : 'activity.unknown');
            const detail = activityDetail(entry.details);
            return h('li', { className: 'dcad-activity-item' }, activityTime(at, { className: 'dcad-activity-time' }), h('span', { className: 'dcad-activity-result', 'data-status': status }, diagnosticIcon(status === 'success' ? 'ready' : status === 'warning' ? 'warning' : 'error'), t(`activity.${status}`)), h('div', { className: 'dcad-activity-body' }, times.length > 1 ? h('details', { className: 'dcad-details' }, h('summary', null, h('strong', null, title), h('span', null, t('activity.repeat').replace('{count}', times.length))), h('div', { className: 'dcad-hint dcad-activity-times' }, ...times.map((time, index) => activityTime(time, { key: index })))) : h('strong', null, title), detail ? h('p', { className: 'dcad-hint' }, detail) : null), status !== 'success' ? h('button', { type: 'button', className: 'dcad-btn dcad-btn-xs', onClick: () => onReview(entry) }, t('activity.review')) : null);
        }
        function ActivityTab({ active, onClear, onReview, office = false }) {
            const path = office ? '/officeace/activities' : '/activities';
            const [records, setRecords] = useState(null);
            const [limit, setLimit] = useState(200);
            const [category, setCategory] = useState('all');
            const [result, setResult] = useState('all');
            const [busy, setBusy] = useState(null);
            const [error, setError] = useState(null);
            const [notice, setNotice] = useState(null);
            const request = useRef(null);
            const operation = useRef({ clearing: false, generation: 0 });
            const load = useCallback(async () => {
                if (operation.current.clearing)
                    return;
                request.current?.abort();
                const controller = new AbortController();
                const generation = operation.current.generation;
                request.current = controller;
                setBusy('refresh');
                setError(null);
                setNotice(null);
                try {
                    const value = await getRoute(path, { signal: controller.signal });
                    if (controller.signal.aborted || generation !== operation.current.generation)
                        return;
                    if (!value?.ok || !Array.isArray(value.records))
                        throw new Error();
                    setRecords(value.records);
                    setLimit(Number.isInteger(value.limit) && value.limit > 0 ? value.limit : 200);
                }
                catch {
                    if (!controller.signal.aborted)
                        setError(t('activity.failed'));
                }
                finally {
                    if (request.current === controller) {
                        request.current = null;
                        setBusy(null);
                    }
                }
            }, [path]);
            useEffect(() => {
                if (active)
                    void load();
                return () => request.current?.abort();
            }, [active, load]);
            const reset = () => { setCategory('all'); setResult('all'); };
            const clear = async () => {
                if (busy || operation.current.clearing || !records?.length)
                    return;
                const prompt = t('activity.clearConfirm').replace('{channel}', t(office ? 'channel.officeace' : 'channel.codearts'));
                if (!window.confirm(prompt.replace('{count}', String(records.length))))
                    return;
                operation.current.clearing = true;
                operation.current.generation += 1;
                request.current?.abort();
                request.current = null;
                setBusy('clear');
                setError(null);
                setNotice(null);
                try {
                    const value = await postRoute(path + '/clear', {});
                    if (!value?.ok)
                        throw new Error();
                    setRecords([]);
                    reset();
                    onClear();
                    setNotice({ kind: 'success', text: t('activity.cleared') });
                }
                catch {
                    setError(t('activity.failed'));
                }
                finally {
                    operation.current.clearing = false;
                    setBusy(null);
                }
            };
            const { days, shown } = activityDays(records ?? [], category, result);
            const filtered = category !== 'all' || result !== 'all';
            return h('div', { className: 'dcad-page dcad-activity' }, h('div', { className: 'dcad-pool-card-head' }, h('div', { className: 'dcad-row' }, h('h2', { className: 'dcad-title' }, t('activity.title')), h('span', { className: 'dcad-hint' }, t('activity.hint').replace('{limit}', String(limit)))), h('div', { className: 'dcad-row dcad-diag-actions' }, h('button', { type: 'button', className: 'dcad-btn', disabled: busy !== null, onClick: load }, diagnosticIcon('refresh'), t(busy === 'refresh' ? 'common.loading' : 'activity.refresh')), h('button', { type: 'button', className: 'dcad-btn dcad-danger', disabled: busy !== null || !records?.length, onClick: clear }, diagnosticIcon('trash'), t(busy === 'clear' ? 'common.loading' : 'activity.clear')))), h(FeatureNotice, { notice }), records === null ? h(Pending, { error, onRetry: load }) : h(React.Fragment, null, error ? h('p', { className: 'dcad-msg dcad-msg-error', role: 'alert' }, error) : null, records.length ? h('div', { className: 'dcad-activity-filters' }, h('label', null, t('activity.category'), h('select', { className: 'dcad-input', value: category, onChange: (event) => setCategory(event.target.value) }, ...['all', 'account', 'models', 'checkin', 'system'].map((value) => h('option', { key: value, value }, t(`activity.${value}`))))), h('label', null, t('activity.status'), h('select', { className: 'dcad-input', value: result, onChange: (event) => setResult(event.target.value) }, ...['all', 'issues', 'success', 'warning', 'error'].map((value) => h('option', { key: value, value }, t(`activity.${value}`))))), filtered ? h('button', { type: 'button', className: 'dcad-btn dcad-btn-xs', onClick: reset }, t('activity.reset')) : null, h('span', { className: 'dcad-hint dcad-activity-count', role: 'status' }, t(filtered ? 'activity.count' : 'activity.total').replace('{shown}', String(shown)).replace('{total}', String(records.length)))) : null, shown ? h('div', { key: category + '-' + result, className: 'dcad-card dcad-activity-list', role: 'region',
                tabIndex: 0, 'aria-label': t('activity.title'), 'aria-busy': busy === 'refresh' }, ...Array.from(days, ([day, rows]) => h('section', { key: day }, h('h3', null, day), h('ol', { 'aria-label': day }, ...rows.map(entry => h(ActivityRow, { key: entry.id, entry, onReview })))))) : h('div', { className: 'dcad-card dcad-empty', role: 'status' }, diagnosticIcon('history'), h('p', { className: 'dcad-hint' }, t(records.length ? 'activity.noMatch' : 'activity.empty')))));
        }
        // ── diagnostics tab ────────────────────────────────────────────────────
        function diagnosticCheckinHint(accounts, rows, now) {
            if (!rows.length)
                return t(accounts.some(row => !row.checkin || row.stale) ? 'pool.checkinInspect' : 'diag.checkinClear');
            if (rows.some(row => checkinRetrySummary(row.checkin, now) === 'ready'))
                return t('diag.checkinHelp');
            const times = rows.map(row => checkinRetryDeadline(row.checkin, now)).filter(Number.isFinite);
            return checkinPoolHint(rows, now, times.length ? Math.min(...times) : null) ?? t('pool.checkinInspectFailures');
        }
        function connectionIssue(status, account, accountError, fromPool = false) {
            if (account?.stale)
                return 'stale';
            if (accountError)
                return 'accountReadFailed';
            const state = account?.health?.state;
            if (['network', 'gateway', 'rate_limited', 'credentials', 'insufficient'].includes(state))
                return state;
            if ((!fromPool && (!status.credential?.configured || status.credential.error)) || account?.stage === 'credentials')
                return 'credentials';
            if (!account)
                return 'loading';
            if (!account.ok)
                return 'accountReadFailed';
            if (account.creditStale || !Number.isFinite(account.credit?.remain))
                return 'credit';
            if (account.credit.remain <= 0)
                return 'insufficient';
            if (!status.catalog?.error && status.catalog?.source === 'cache' && status.catalog.models > 0)
                return 'local';
            return status.catalog?.source !== 'gateway' || status.catalog.error ? 'catalogIssue' : 'ready';
        }
        const diagnosticIcons = {
            trash: 'M3 6h18M9 6V3h6v3M5 6l1 14a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1l1-14M10 10v7m4-7v7',
            error: 'M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 0 1 19 0ZM9 9l6 6m0-6-6 6',
            refresh: 'M21 5v6h-6M3 19v-6h6M5 8a8 8 0 0 1 13-2l3 5M3 13l3 5a8 8 0 0 0 13-2',
            copy: 'M10 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM15 5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2',
            ready: 'M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 0 1 19 0ZM7.5 12l3 3 6-6',
            warning: 'M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 0 1 19 0ZM12 7.5v6m0 3h.01',
            credentials: 'M12 2.5 20 6v5c0 5.3-3.3 8.4-8 10.5C7.3 19.4 4 16.3 4 11V6Z',
            catalog: 'm12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5',
            history: 'M3 5v5h5M3 10a9 9 0 1 1 1 6M12 7v5l3 2',
            account: 'M16 7.5a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 20a8 6 0 0 1 16 0',
            details: 'M5 3h10l4 4v14H5ZM14 3v5h5M9 12h6m-6 4h6',
            report: 'm7 7-5 5 5 5M17 7l5 5-5 5M14 4l-4 16',
        };
        function diagnosticIcon(kind, tone) {
            return h('svg', { className: 'dcad-diag-icon', 'data-tone': tone, viewBox: '0 0 24 24', 'aria-hidden': true,
                fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }, h('path', { d: diagnosticIcons[kind] }));
        }
        function DiagnosticsHeading() {
            return h('div', { className: 'dcad-row' }, h('h2', { className: 'dcad-title' }, t('diag.title')), h('span', { className: 'dcad-hint' }, t('diag.version'), ' v', PACKAGE_VERSION));
        }
        function DiagnosticSummary({ busy, refresh, navigate, statusError, current, credential, catalog }) {
            const action = (id, label) => h('button', { type: 'button', className: 'dcad-btn dcad-btn-xs',
                disabled: !!busy, onClick: () => id === 'account' || id === 'models' ? navigate(id) : refresh(id),
            }, t(busy === id ? 'common.loading' : label));
            const hint = Number.isFinite(current.credit)
                ? t('diag.balance').replace('{amount}', formatCredits(current.credit)) : current.hint;
            const source = credential.label
                ? [t('pool.preferred').replace('{account}', () => credential.label), credential.source].join(' · ')
                : credential.source;
            return h('div', { className: 'dcad-card dcad-diagnostic-summary' }, h('div', { className: 'dcad-reading' }, current.ready ? diagnosticIcon('ready', 'ok') : current.loading ? diagnosticIcon('history') : diagnosticIcon('warning', 'warn'), h('strong', null, t('diag.current')), h('div', { className: 'dcad-reading-value', role: 'status' }, h('p', { className: 'dcad-hint' }, current.text), !statusError && hint ? h('p', { className: 'dcad-hint' }, hint) : null), !statusError && current.canReadCredit ? action('credit', 'diag.creditRefresh') : null), !statusError ? h('div', { className: 'dcad-reading' }, diagnosticIcon('credentials', credential.title === 'diag.configured' ? undefined : 'warn'), h('strong', null, t(credential.title)), h('p', { className: 'dcad-hint dcad-reading-value' }, source), credential.manage ? action('account', 'diag.account') : null) : null, !statusError ? h('div', { className: 'dcad-reading' }, diagnosticIcon('catalog', catalog.warning ? 'warn' : undefined), h('strong', null, t(catalog.title)), h('p', { className: 'dcad-hint dcad-reading-value' }, [
                t('diag.modelCount').replace('{count}', String(catalog.count ?? 0)),
                catalog.available != null ? t('models.chatCount').replace('{count}', String(catalog.available)) : null,
                catalog.refreshedAt ? t('models.refreshedAt') + ' ' + formatTime(catalog.refreshedAt) : null,
            ].filter(Boolean).join(' · ')), catalog.sync ? action('sync', 'diag.sync') : catalog.manage ? action('models', 'diag.models') : null) : null);
        }
        function diagnosticAdvice(failure, action) {
            if (!failure)
                return null;
            if (failure.reason === 'rate_limited' && (!action || action === 'models.request'))
                return 'diag.chatRateLimit';
            if (failure.reason === 'gateway')
                return !action || action.startsWith('models.') ? 'diag.gatewayHelp' : 'diag.serviceHelp';
            return 'diag.' + failure.reason;
        }
        function DiagnosticHistory({ failure, selectedHistory, onClearHistory, statusError, navigate, advice, recentTitle = 'diag.recent', manageAccount = false, manageModels = false }) {
            const action = selectedHistory?.action ?? failure?.action;
            return h('section', { className: 'dcad-card dcad-diag-history' }, h('div', { className: 'dcad-pool-card-head' }, h('h3', { className: 'dcad-diag-heading' }, diagnosticIcon('history'), t(selectedHistory ? 'diag.selectedActivity' : recentTitle)), selectedHistory ? h('button', { type: 'button', className: 'dcad-btn-xs', onClick: onClearHistory }, t('diag.showLatest'))
                : statusError ? h('span', { className: 'dcad-hint' }, t('diag.lastSnapshot'))
                    : !failure ? h('span', { className: 'dcad-hint' }, t('diag.noErrors')) : null), failure ? h('div', { className: 'dcad-diag-history-body' }, h('div', { className: 'dcad-row' }, h('strong', null, t('health.' + failure.reason)), h('span', { className: 'dcad-hint' }, [
                action ? t('activity.action.' + action) : selectedHistory ? t('activity.unknown') : null,
                failure.phase === 'before_output' ? t('diag.before') : failure.phase === 'credentials' ? t('diag.authPhase') : null,
                formatTime(failure.at),
            ].filter(Boolean).join(' · '))), failure.phase === 'partial' ? h('p', { className: 'dcad-msg dcad-msg-warn' }, t('diag.partial')) : null, advice ? h('p', { className: 'dcad-hint' }, t(advice)) : null, h('div', { className: 'dcad-row' }, manageAccount ? h('button', { type: 'button', className: 'dcad-btn', onClick: () => navigate('account') }, t('diag.account')) : null, h('button', { type: 'button', className: 'dcad-btn', onClick: () => navigate('activity') }, t('tab.activity')), manageModels ? h('button', { type: 'button', className: 'dcad-btn', onClick: () => navigate('models') }, t('diag.models')) : null)) : null);
        }
        function DiagnosticsFrame({ active, busy, refresh, reportText, rows, statusError, errors = [], children }) {
            const [copyNotice, setCopyNotice] = useState(null);
            const [reportOpen, setReportOpen] = useState(false);
            useEffect(() => { setCopyNotice(null); }, [active, reportText]);
            const copyReport = async () => {
                try {
                    if (!navigator.clipboard?.writeText)
                        throw new Error('clipboard unavailable');
                    await navigator.clipboard.writeText(reportText);
                    setCopyNotice({ kind: 'success', text: t('diag.copied') });
                }
                catch {
                    setReportOpen(true);
                    setCopyNotice({ kind: 'error', text: t('diag.copyFailed') });
                }
            };
            return h('div', { className: 'dcad-page dcad-diagnostics' }, h('div', { className: 'dcad-pool-card-head' }, h(DiagnosticsHeading), h('div', { className: 'dcad-row dcad-diag-actions' }, h('button', { type: 'button', className: 'dcad-btn', disabled: !!busy, onClick: () => refresh() }, diagnosticIcon('refresh'), t(busy === 'refresh' ? 'common.loading' : 'diag.reload')), h('button', { type: 'button', className: 'dcad-btn', onClick: copyReport }, diagnosticIcon('copy'), t('diag.copy')))), copyNotice ? h('p', { className: `dcad-msg dcad-msg-${copyNotice.kind === 'error' ? 'error' : 'ok'}`, role: 'status' }, copyNotice.text) : null, children, h(DiagnosticDetails, { rows, statusError, errors, reportOpen, setReportOpen, reportText }));
        }
        function diagnosticRows({ provider, gateway, connectionType, credentialPath, source, count, refreshedAt, catalogError, credentialError }) {
            return [
                { label: t('diag.provider'), value: provider, mono: true },
                { label: t('diag.gateway'), value: gateway, mono: true },
                { label: t('diag.connectionType'), value: connectionType },
                { label: t('diag.credentialPath'), value: credentialPath, mono: true },
                { label: t('models.source'), value: catalogSourceLabel(source) },
                { label: t('models.count'), value: String(count ?? 0) },
                { label: t('models.refreshedAt'), value: formatTime(refreshedAt) },
                { label: t('diag.catalogError'), value: catalogError || t('diag.none'), bad: Boolean(catalogError) },
                { label: t('diag.credentialError'), value: credentialError || t('diag.none'), bad: Boolean(credentialError) },
            ];
        }
        function DiagnosticDetails({ rows, statusError, errors, reportOpen, setReportOpen, reportText }) {
            return h('div', { className: 'dcad-card dcad-diag-files' }, h('details', { className: 'dcad-details' }, h('summary', null, diagnosticIcon('details'), t('diag.details')), statusError ? h('p', { className: 'dcad-hint' }, t('diag.lastSnapshot')) : null, errors.length ? h('p', { className: 'dcad-hint dcad-danger' }, [...new Set(errors)].join('；')) : null, h('div', { className: 'dcad-diag' }, ...rows.map((row) => h('div', { key: row.label, className: 'dcad-diag-row' }, h('span', { className: 'dcad-diag-label' }, row.label), h('span', { className: `dcad-diag-value${row.mono ? ' dcad-diag-mono' : ''}${row.bad ? ' dcad-diag-bad' : ''}` }, row.value))))), h('details', { className: 'dcad-details', open: reportOpen, onToggle: (event) => setReportOpen(event.currentTarget.open) }, h('summary', null, diagnosticIcon('report'), t('diag.reportTitle')), h('p', { className: 'dcad-hint' }, t('diag.reportHint')), h('pre', { className: 'dcad-pre', tabIndex: 0 }, reportText)));
        }
        function DiagnosticsTab({ active, status, statusError, account: resolved, accountError, pool, poolError, models, checkin, navigate, onRefresh, onReadCredit, onActivated, selectedHistory, onClearHistory }) {
            const [busy, setBusy] = useState(null);
            const pending = useRef(false);
            const [notice, setNotice] = useState(null);
            const [switchNotice, setSwitchNotice] = useState(null);
            const [editor, setEditor] = useState(null);
            const failure = safeLastFailure(selectedHistory ?? status.lastFailure);
            const now = Date.now();
            const view = routingView(pool, now, pool?.routing, resolved);
            const resolvedSource = resolved?.source ?? status.credential?.source;
            const environment = view.environment || resolvedSource === 'env';
            // /account verifies the default credential, which can fall back to the
            // desktop client. Chat binds the preferred local pool row directly.
            const local = !environment && (view.enabled || view.accounts.length > 0);
            const preferred = local ? view.preferred : null;
            const fromPool = preferred && (resolvedSource === 'codearts' || preferred.id !== (resolved?.accountId ?? view.savedId));
            const waitingForPool = !environment && !pool;
            const account = waitingForPool || (local && !preferred) ? null : fromPool
                ? { ...preferred, accountId: preferred.id, ok: !preferred.stale && !preferred.error && preferred.health?.state !== 'credentials' }
                : resolved;
            const source = waitingForPool ? null : local ? 'file' : resolvedSource;
            const issue = statusError ? 'statusReadFailed'
                : !environment && poolError ? 'accountReadFailed'
                    : waitingForPool ? 'loading'
                        : local && !preferred ? 'noPreferred'
                            : connectionIssue(status, account, fromPool ? null : accountError, fromPool);
            const needAccount = issue === 'credentials';
            const needCatalog = !['gateway', 'cache'].includes(status.catalog?.source) || status.catalog?.error || status.catalog?.models === 0;
            const missingCredit = account?.ok && (account.creditStale || !Number.isFinite(account.credit?.remain));
            const currentText = issue === 'loading' ? t('common.loading')
                : issue === 'noPreferred' ? t(view.memberCount ? 'pool.noReady' : 'pool.autoEmpty')
                    : issue === 'insufficient' ? t('diag.currentInsufficient')
                        : issue === 'gateway' ? t('diag.serviceHelp') : t('diag.' + issue);
            const catalogSummary = status.catalog?.source === 'fallback' ? 'diag.catalogFallback'
                : status.catalog?.source === 'cache' ? 'diag.catalogCached'
                    : needCatalog ? 'diag.catalogIssue' : 'diag.catalogSynced';
            // Credential and catalog errors already have dedicated rows below.
            const errors = [account?.error, statusError, accountError, poolError]
                .filter(error => error && error !== status.credential?.error && error !== status.catalog?.error);
            const reportText = JSON.stringify({
                ...diagnosticReport(status, account, source),
                ...(statusError ? { statusStale: true } : {}),
                ...(selectedHistory ? { selectedActivity: { action: selectedHistory.action, ...failure } } : {}),
            }, null, 2);
            const checkinIssue = ['checkin.manual', 'checkin.auto'].includes(selectedHistory?.action);
            const checkinSetting = ['checkin.enable', 'checkin.disable'].includes(selectedHistory?.action);
            const modelIssue = !selectedHistory || selectedHistory.action?.startsWith('models.') || selectedHistory.action?.startsWith('catalog.');
            // A historical error stays visible after a switch. Only suggest switching
            // again if a newer failure occurred or the new balance is still insufficient.
            const switched = switchNotice?.switchedAt >= failure?.at && switchNotice.id === view.savedId
                && switchNotice.id === account?.accountId && !accountError && !account.creditStale && account.credit?.remain > 0;
            const showSwitch = issue === 'insufficient' || (!checkinIssue && !switched && failure?.reason === 'insufficient');
            const showCredentials = needAccount || failure?.reason === 'credentials';
            const showRecovery = showSwitch || showCredentials || checkinIssue || (!environment && selectedHistory?.action === 'account.check');
            const advice = !failure ? null
                : checkinSetting ? 'diag.checkinSettings'
                    : checkinIssue && failure.reason !== 'credentials' ? null
                        : failure.reason === 'insufficient' && switched && !showSwitch ? null
                            : diagnosticAdvice(failure, selectedHistory?.action);
            const canCheck = !poolError && view.accounts.length > 0;
            // The saved account supplying /account and the pool's preferred account
            // may differ. Neither is an alternative to the current connection.
            const availableAccounts = view.accounts.filter(row => row.id !== resolved?.accountId && !row.active && !row.switchDisabled && !row.cooling
                && !row.creditStale && !row.stale && row.health?.state === 'available' && Number.isFinite(row.credit?.remain) && row.credit.remain > 0);
            const checkinRows = checkinIssue ? view.accounts.filter(row => !row.stale && (row.checkin?.reason || checkinRetrySummary(row.checkin, now))) : [];
            const deadlines = [
                ...(local ? (pool?.routing?.cooldowns ?? []).map(entry => entry.until) : []),
                ...checkinRows.map(row => checkinRetryDeadline(row.checkin, now)),
            ].filter(at => Number.isFinite(at) && at > now);
            useDeadline(active && deadlines.length ? Math.min(...deadlines) : null);
            const credentialAccounts = view.accounts.filter(row => !row.stale && (row.health?.state === 'credentials' ||
                (needAccount && source !== 'codearts' && row.id === (account?.accountId ?? view.savedId))));
            const editing = active && editor && !environment && !poolError && view.accounts.some(row => !row.stale && row.id === editor.id && row.authType === editor.authType);
            useEffect(() => {
                if (editor && !editing)
                    setEditor(null);
            }, [editor, editing]);
            useEffect(() => {
                setNotice(null);
                setSwitchNotice(current => current?.undoToken ? current : null);
            }, [active, selectedHistory]);
            const repairResult = result => {
                if (result.kind === 'success' && result.accountId && result.accountId !== editor.id) {
                    setNotice({ kind: 'warn', text: t('diag.otherAccount').replace('{name}', editor.label) });
                    return;
                }
                setNotice(result);
                if (result.kind === 'success')
                    setEditor(null);
            };
            const refreshAfterRepair = async () => {
                const reads = await onRefresh();
                if (reads.includes(false))
                    setNotice(current => current?.kind === 'success'
                        ? { kind: 'warn', text: t('diag.savedRefreshFailed') } : current);
            };
            const retryCheckin = async (row) => {
                if (pending.current || checkin.running || poolError || !checkinRows.includes(row) || checkinRetrySummary(row.checkin, now) !== 'ready')
                    return;
                pending.current = true;
                setBusy('checkin');
                setNotice(null);
                try {
                    await checkin.run(row, result => setNotice({ ...result, text: row.label + ' · ' + result.text }));
                }
                finally {
                    pending.current = false;
                    setBusy(null);
                }
            };
            const refresh = async (action = 'refresh') => {
                if (pending.current)
                    return;
                pending.current = true;
                setBusy(action);
                setNotice(null);
                try {
                    if (action === 'credit') {
                        const fresh = await onReadCredit(preferred?.id, fromPool);
                        setNotice(fresh ? { kind: 'success', text: t('diag.creditDone') } : { kind: 'warn', text: t('credit.unavailable') });
                        return;
                    }
                    let result = { kind: 'success', text: t('diag.reloaded') };
                    if (action === 'sync') {
                        const sync = await getRoute('/refresh');
                        result = sync.ok ? { kind: 'success', text: t('diag.catalogSynced') }
                            : { kind: 'error', text: t(sync.stale ? 'diag.stale' : 'models.refreshFailed') };
                    }
                    else if (action === 'check') {
                        const checked = await postRoute('/accounts/check-all', {});
                        if (!checked.ok || !Array.isArray(checked.accounts))
                            throw new Error();
                        result = accountCheckNotice(checked.accounts);
                    }
                    const reads = await onRefresh();
                    if (reads.includes(false) && result.kind === 'success')
                        result = { kind: 'warn', text: t('diag.incomplete') };
                    setNotice(result);
                }
                catch {
                    setNotice({ kind: 'error', text: t(action === 'sync' ? 'models.refreshFailed' : action === 'check' ? 'diag.checkFailed' : 'diag.incomplete') });
                }
                finally {
                    pending.current = false;
                    setBusy(null);
                }
            };
            const switchAccount = async (candidate, undoToken = '') => {
                if (pending.current || environment || (!undoToken && (poolError || !availableAccounts.includes(candidate))))
                    return;
                pending.current = true;
                setBusy(undoToken ? 'undo' : candidate.id);
                setNotice(null);
                setSwitchNotice(null);
                try {
                    const result = await requestSwitch(candidate, undoToken);
                    onActivated(result);
                    creditsChanged();
                    setSwitchNotice(undoToken ? result : { ...result, switchedAt: Date.now() });
                    await onRefresh();
                }
                catch (error) {
                    setSwitchNotice({ kind: 'error', text: t(undoToken ? 'pool.undoFailed' : 'pool.switchFailed')
                            .replace('{account}', candidate.label).replace('{error}', error.message) });
                }
                finally {
                    pending.current = false;
                    setBusy(null);
                }
            };
            // `mono` marks a machine value a user copies verbatim; `bad` marks a field
            // that is reporting a failure, so a wall of same-coloured rows still shows
            // where the problem is. Both are the reference's own conventions.
            const credentialSource = t(source === 'env' ? 'start.env' : source === 'codearts' ? 'start.desktop' : source === 'file' ? 'pool.title' : 'account.sourceNone');
            const rows = [
                ...diagnosticRows({
                    provider: status.provider ?? PROVIDER_ID, gateway: status.settings?.gateway ?? t('diag.gatewayDefault'), connectionType: credentialSource,
                    credentialPath: status.credential?.pathInUse ?? status.credential?.path ?? '—',
                    source: status.catalog?.source, count: status.catalog?.models, refreshedAt: status.catalog?.refreshedAt,
                    catalogError: status.catalog?.error, credentialError: status.credential?.error,
                }),
                // The settings-page gates, reported rather than guessed: without a Config
                // schema the Host emits no namespace, and Settings → Models then hides
                // this provider's row with no error anywhere.
                {
                    label: t('diag.configSchema'),
                    value: status?.registration?.configSchema
                        ? (status.registration.settingsNs ?? t('diag.none'))
                        : t('diag.schemaMissing'),
                    bad: status?.registration?.configSchema !== true,
                    mono: status?.registration?.configSchema === true,
                },
            ];
            const credentialSummary = !status.credential?.configured ? 'diag.notConfigured' : needAccount ? 'diag.credentialIssue' : 'diag.configured';
            const canRefreshCredit = !statusError && !needAccount && (environment || !poolError) && issue !== 'noPreferred' && (fromPool || accountError || account?.ok);
            // The two routes can finish in either order. Only count choices from a matching saved catalog.
            const counts = useMemo(() => catalogCounts(models), [models]);
            const sameCatalog = models && counts.total === status.catalog?.models
                && models.refreshedAt === status.catalog?.refreshedAt && models.source === status.catalog?.source
                && !models.loading && !models.selectionIncomplete && !models.selectionNeedsAccount;
            const available = !sameCatalog ? null : models.providerEnabled === false ? 0 : counts.compatible;
            return h(DiagnosticsFrame, { active, busy, refresh, reportText, rows, statusError, errors }, h(FeatureNotice, { notice }), h(DiagnosticSummary, { busy, refresh, navigate, statusError,
                current: { ready: issue === 'ready' || issue === 'local', loading: issue === 'loading', text: currentText, canReadCredit: canRefreshCredit,
                    credit: account?.ok && !account.stale && !account.creditStale && !accountError && !poolError ? account.credit?.remain : null,
                    hint: missingCredit && issue !== 'credit' && !needAccount ? t('diag.credit') : null },
                credential: { title: credentialSummary, label: preferred?.label, source: credentialSource, manage: !showRecovery && !checkinSetting },
                catalog: { title: catalogSummary, warning: needCatalog, count: status.catalog?.models, available,
                    refreshedAt: status.catalog?.refreshedAt, sync: !needAccount && (needCatalog || status.credential?.configured) },
            }), h(DiagnosticHistory, { failure, selectedHistory, onClearHistory, statusError, navigate, advice,
                manageAccount: checkinSetting, manageModels: modelIssue }), active && (showRecovery || editing || switchNotice) ? h('div', { className: 'dcad-card dcad-diagnostic-recovery' }, h('div', { className: 'dcad-pool-card-head' }, h('h3', { className: 'dcad-diag-heading' }, diagnosticIcon('account'), t('diag.recovery')), showRecovery && (!environment || checkinIssue) ? h('div', { className: 'dcad-row' }, canCheck ? h('button', { type: 'button', className: 'dcad-btn dcad-btn-xs',
                disabled: !!busy || !!editing || !!checkin.running, onClick: () => refresh('check') }, t(busy === 'check' ? 'pool.checkAllLoading' : 'diag.accountCheck')) : null, h('button', { type: 'button', className: 'dcad-btn dcad-btn-xs', onClick: () => navigate('account') }, t('diag.account'))) : null), environment && (showSwitch || showCredentials) ? h('p', { className: 'dcad-hint' }, t('diag.environment')) : null, !environment && pool && !poolError && showCredentials && source === 'codearts' ? h('p', { className: 'dcad-hint' }, t('diag.desktop')) : null, showRecovery && !pool && !poolError ? h('p', { className: 'dcad-hint' }, t('common.loading')) : null, poolError ? h('p', { className: 'dcad-hint' }, t('diag.accountReadFailed')) : null, checkinIssue && pool && !poolError && !editing ? h(React.Fragment, null, h('strong', null, t('diag.checkinStatus')), h('p', { className: 'dcad-hint' }, diagnosticCheckinHint(view.accounts, checkinRows, now)), ...checkinRows.map(row => h('div', { key: row.id, className: 'dcad-row dcad-checkin-row' }, h('span', null, row.label), h(CheckinCell, { account: row, now, dailyCheckinEnabled: status.settings?.dailyCheckinEnabled === true,
                disabled: !!busy || !!checkin.running, running: checkin.running?.id === row.id, onRetryCheckin: retryCheckin })))) : null, showRecovery && !environment && pool && !poolError && !editing ? h(React.Fragment, null, showCredentials ? credentialAccounts.map(row => h('div', { key: row.id, className: 'dcad-row' }, h('span', null, row.label), h('button', { type: 'button', className: 'dcad-btn dcad-btn-xs', disabled: !!busy,
                onClick: () => { setNotice(null); setEditor({ id: row.id, authType: row.authType, label: row.label }); } }, t(row.authType === 'browser' ? 'diag.reauthorize' : 'health.update')))) : null, showSwitch ? h(React.Fragment, null, h(RoutingSummary, { view, now, compact: true }), availableAccounts.length ? h('p', { className: 'dcad-hint' }, t('pool.rule')) : null, availableAccounts.length ? availableAccounts.map(row => h('div', { key: row.id, className: 'dcad-row' }, h('span', null, row.label, ' · ', formatCredits(row.credit.remain), ' ', t('pool.colCredits')), h('button', { type: 'button', className: 'dcad-btn dcad-btn-xs', disabled: !!busy, 'aria-label': row.switchLabel,
                onClick: () => switchAccount(row) }, t(busy === row.id ? 'pool.switching' : row.needsJoin ? 'pool.joinActivate' : 'pool.activate')))) : h('p', { className: 'dcad-hint' }, t('diag.noAlternative'))) : null) : null, editing ? h(AccountTools, {
                key: editor.id, hasAccounts: true, updateTarget: editor, onDismiss: () => setEditor(null), disabled: !!busy,
                onResult: repairResult, onChanged: refreshAfterRepair,
            }) : null, h(SwitchNotice, { notice: switchNotice, view, busy: !!busy || !!editing, onActivate: switchAccount })) : null);
        }
        // ── the settings nav glyph ────────────────────────────────────────────
        /**
         * The row's icon.
         *
         * The shell asks for a square edge and says whether this row is selected;
         * honouring both keeps the glyph on the same rhythm as the built-in rows'
         * own icons. It is registered under the SAME id as the settings section —
         * that pairing is how the shell knows which row the glyph belongs to, and an
         * unmatched id never renders at all.
         */
        function NavIcon(props) {
            const edge = typeof props?.size === 'number' ? props.size : 16;
            return h('img', {
                src: NAV_ICON,
                alt: '',
                'aria-hidden': true,
                width: edge,
                height: edge,
                style: {
                    display: 'block',
                    borderRadius: '4px',
                    flexShrink: 0,
                    opacity: props?.active === false ? 0.75 : 1,
                },
            });
        }
        // Harness lists newer releases newest first. Match the Plugins panel's
        // default choice and discard checks made for a different installed build.
        function availableUpdate(check) {
            const list = check?.phase === 'done' ? check.list : null;
            if (list?.status !== 'listed' || list.installed !== PACKAGE_VERSION || !Array.isArray(list.versions))
                return '';
            const [current, prerelease] = PACKAGE_VERSION.split('+')[0].split('-');
            return list.versions.find(v => {
                if (v?.bundle !== true || v.prerelease !== false || v.incompatible !== undefined || v.deprecated !== undefined)
                    return false;
                if (typeof v.version !== 'string' || !/^\d+\.\d+\.\d+(?:\+[\w.-]+)?$/.test(v.version))
                    return false;
                const order = v.version.split('+')[0].localeCompare(current, 'en', { numeric: true });
                return order > 0 || (order === 0 && !!prerelease);
            })?.version ?? '';
        }
        function ProjectStarLink() {
            const repository = 'https://github.com/Jensen0925/dsh-codearts-dock';
            return h('a', { className: 'dcad-brand-encourage', href: repository, title: repository, target: '_blank', rel: 'noopener noreferrer' },
            // GitHub mark from Simple Icons (https://simpleicons.org/icons/github.svg).
            h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', 'aria-hidden': true }, h('path', { d: 'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12' })), t('brand.encourage'), h('svg', { className: 'dcad-brand-star', width: 13, height: 13, viewBox: '0 0 24 24', 'aria-hidden': true }, h('path', { d: 'M12 1.5 15.3 8.2 22.7 9.3 17.35 14.5 18.6 21.9 12 18.4 5.4 21.9 6.65 14.5 1.3 9.3 8.7 8.2Z' })));
        }
        /** Small line icons that follow each tab's active text colour. */
        function SettingsTabIcon({ kind }) {
            const common = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' };
            const shapes = {
                account: [
                    h('circle', { cx: 9, cy: 7, r: 3.5, ...common }),
                    h('path', { d: 'M2.5 20v-1.2a6.5 6.5 0 0 1 13 0V20M17 4.2a3.5 3.5 0 0 1 0 6.6M18.5 14a5.2 5.2 0 0 1 3 4.8V20', ...common }),
                ],
                models: [
                    h('path', { d: 'm12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5', ...common }),
                ],
                activity: [
                    h('path', { d: 'M2 12h4l3-8 4 16 3-8h6', ...common }),
                ],
                diagnostics: [
                    h('path', { d: 'M9.9 2.8a3 3 0 0 1 4.2 0l7.1 7.1a3 3 0 0 1 0 4.2l-7.1 7.1a3 3 0 0 1-4.2 0l-7.1-7.1a3 3 0 0 1 0-4.2l7.1-7.1Z', ...common }),
                    h('path', { d: 'M12 8v5m0 3h.01', ...common }),
                ],
            };
            return h('svg', { className: 'dcad-tab-icon', viewBox: '0 0 24 24', 'aria-hidden': true }, ...(shapes[kind] ?? []));
        }
        // A partial snapshot must not replace a usable account or its model draft.
        function validOfficeAccounts(value) {
            if (value?.ok !== true || !Array.isArray(value.accounts))
                return false;
            const ids = new Set();
            for (const account of value.accounts) {
                if (typeof account?.id !== 'string' || !account.id || ids.has(account.id)
                    || !['native', 'gateway', 'host'].includes(account.kind) || typeof account.label !== 'string'
                    || !Number.isSafeInteger(account.updatedAt))
                    return false;
                ids.add(account.id);
            }
            return ids.size ? ids.has(value.activeId) : value.activeId === null;
        }
        function validOfficeStatus(value) {
            if (!validOfficeAccounts(value) || !Array.isArray(value.models) || (!value.activeId && value.models.length))
                return false;
            if (value.modelsLoading !== undefined && typeof value.modelsLoading !== 'boolean')
                return false;
            const models = new Set();
            for (const model of value.models) {
                if (typeof model?.id !== 'string' || !model.id || models.has(model.id) || typeof model.name !== 'string'
                    || typeof model.enabled !== 'boolean' || typeof model.compatible !== 'boolean'
                    || [model.strengths, model.declaredStrengths].some(levels => levels != null && !Array.isArray(levels)))
                    return false;
                models.add(model.id);
            }
            return value.enabledIds == null || Array.isArray(value.enabledIds) && value.enabledIds.every(id => models.has(id));
        }
        /** Never prefill a saved key. Keep the draft within the form until submission. */
        function OfficeAccountForm({ account, busy, onSave, onCancel }) {
            const [label, setLabel] = useState(account?.label ?? '');
            const [baseUrl, setBaseUrl] = useState(account?.baseUrl ?? '');
            const [apiKey, setApiKey] = useState('');
            const canSave = !busy && Boolean(label.trim() && baseUrl.trim() && apiKey.trim());
            const submit = (event) => {
                event.preventDefault();
                if (!canSave)
                    return;
                setApiKey('');
                return onSave({
                    ...(account && { id: account.id, updatedAt: account.updatedAt, previousLabel: account.label }),
                    label: label.trim(), baseUrl: baseUrl.trim(), apiKey: apiKey.trim(),
                });
            };
            return h(AccountCredentialForm, {
                title: account ? t('office.edit') : null, safety: t('office.safety'),
                helpTitle: t('office.connect'), help: t('office.requirements'), onSubmit: submit,
                submitLabel: t(busy === '/accounts/save' ? 'office.verifying' : 'office.save'),
                canSubmit: canSave, disabled: !!busy, onCancel,
            }, h('div', { className: 'dcad-fields' }, h('label', { className: 'dcad-form-field' }, t('pool.namePlaceholder'), h('input', { className: 'dcad-input', 'aria-label': t('pool.namePlaceholder'), required: true, maxLength: 64, disabled: !!busy,
                value: label, onChange: event => setLabel(event.target.value) })), h('label', { className: 'dcad-form-field' }, t('office.baseUrl'), h('input', { className: 'dcad-input', type: 'url', 'aria-label': t('office.baseUrl'), required: true, disabled: !!busy,
                value: baseUrl, maxLength: 2048, placeholder: 'https://gateway.example.com/v1', spellCheck: false, onChange: event => setBaseUrl(event.target.value) }))), h('div', { className: 'dcad-fields' }, h(SecretField, {
                id: 'dcad-office-key', label: t('office.key'), value: apiKey, autoComplete: 'new-password', required: true,
                maxLength: 8192, placeholder: account ? t('office.newKey') : '', disabled: !!busy, onChange: event => setApiKey(event.target.value),
            })));
        }
        // Map the provider's account-scoped catalog to the same view used by
        // CodeArts. Drafts, batch preview, testing and saving share one panel.
        function officeCatalog(status, account) {
            if (!account)
                return { source: 'gateway', scope: null, testSource: null, models: [], enabledIds: [] };
            return {
                source: 'gateway', scope: account.id, testSource: account.kind, testAccountId: account.id,
                changes: status.changes,
                refreshedAt: account.refreshedAt ?? account.updatedAt, models: status.models, selectionIsDefault: status.selectionIsDefault,
                loading: account.kind === 'native' && status.modelsLoading === true,
                enabledIds: status.enabledIds ?? status.models.filter(row => row.enabled && row.compatible).map(row => row.id),
            };
        }
        const OFFICE_DAY = 86_400_000;
        const BEIJING_OFFSET = 8 * 3_600_000;
        const officeCheckinDay = (at) => Math.floor((at + BEIJING_OFFSET) / OFFICE_DAY);
        function officeAccountRows(status, reading) {
            return status.accounts.map(account => {
                const active = status.activeId === account.id;
                return {
                    ...account, active, role: active ? 'pool.current' : undefined,
                    switchDisabled: active || (account.kind === 'host' && !status.hostAvailable),
                    switchLabel: t('chip.switchTo').replace('{account}', () => account.label),
                    ...(active && account.kind === 'native' && reading?.id === account.id ? reading : null),
                };
            }).sort((a, b) => Number(b.active) - Number(a.active));
        }
        function OfficeAccountsTab({ status, active, linked, gateways, busy, notice, editing, login, formOpen, providerActions, edit, run, signIn, reading, refresh, close, navigate }) {
            const [expanded, setExpanded] = useState(false);
            const [targetId, setTargetId] = useState(null);
            const [setup, setSetup] = useState(!status.accounts.length);
            useEffect(() => {
                if (!status.accounts.length || !notice || notice.error)
                    setSetup(!status.accounts.length);
            }, [status.accounts.length, notice]);
            const now = useAccountClock(!!status.lastRequest);
            const threshold = useCreditThreshold(officeThreshold);
            const disabled = !!busy || formOpen;
            const native = active?.kind === 'native';
            const hasSigned = (account) => account.kind === 'native' && Number.isSafeInteger(account.claimedAt)
                && account.claimedAt <= now && officeCheckinDay(account.claimedAt) === officeCheckinDay(now);
            useDeadline(status.accounts.some(hasSigned) ? (officeCheckinDay(now) + 1) * OFFICE_DAY - BEIJING_OFFSET : null);
            const checkedIn = native && hasSigned(active);
            const accounts = officeAccountRows(status, reading).map(account => {
                const host = account.kind === 'host';
                const local = account.kind === 'native';
                const catalog = t('office.catalog').replace('{count}', String(account.modelCount));
                return {
                    ...account,
                    managed: host, renameable: !host, editLabel: host || local ? null : t('office.edit'),
                    removeLabel: t(host ? 'office.unlink' : 'pool.remove'),
                    sourceLabel: host ? t('office.host') : local ? t('auth.browser') : account.baseUrl,
                    sourceTitle: local ? t('office.native') : undefined,
                    healthLabel: host && !status.hostAvailable ? t('office.hostMissing') : local ? catalog : t('office.catalogAvailable'),
                    checkin: local ? { office: true, claimedToday: hasSigned(account) } : undefined,
                    checkinManaged: local ? null : catalog,
                };
            });
            const remove = account => {
                const host = account.kind === 'host';
                const prompt = t(host ? 'office.unlinkConfirm' : account.kind === 'native' ? 'office.removeNative' : 'office.remove');
                if (window.confirm(prompt.replace('{name}', () => account.label))) {
                    return run('/accounts/remove', { id: account.id, updatedAt: account.updatedAt }, t(host ? 'office.unlinked' : 'office.removed'));
                }
            };
            const open = !accounts.length || expanded || !!login || formOpen;
            const rewards = native || providerActions;
            const target = accounts.find(account => account.id === targetId);
            const rowKind = path => path === '/accounts/activate' ? 'activate' : path === '/accounts/rename' ? 'rename' : null;
            const rowAction = target && rowKind(busy) ? { id: targetId, kind: rowKind(busy) } : null;
            const result = notice && !notice.catalog && (!notice.upstream || providerActions)
                ? { kind: notice.error ? 'error' : 'success', text: notice.text } : null;
            const rowNotice = result && target && rowKind(notice.path) ? {
                ...result, id: targetId,
                text: !notice.error ? notice.text : notice.path === '/accounts/rename'
                    ? `${t('pool.nameSaveFailed')}：${notice.text}`
                    : t('pool.switchFailed').replace('{account}', () => target.label).replace('{error}', () => notice.text),
            } : null;
            const loginResult = result && !notice.path && open && !formOpen ? result : null;
            const showSetup = active && setup && result?.kind === 'success' && ['/status', '/accounts/save', '/accounts/connect'].includes(notice.path);
            const activate = account => {
                if (account.switchDisabled || disabled)
                    return;
                setTargetId(account.id);
                return run('/accounts/activate', { id: account.id, updatedAt: account.updatedAt }, t('pool.switched').replace('{account}', () => account.label));
            };
            const rename = async (account, label) => {
                setTargetId(account.id);
                return (await run('/accounts/rename', {
                    id: account.id, updatedAt: account.updatedAt, previousLabel: account.label, label: label.trim(),
                }, t('pool.nameSaved')))?.ok === true;
            };
            const saveConnection = async (path, body, message) => {
                const result = await run(path, body, t(message));
                if (result?.ok)
                    setExpanded(false);
            };
            const canTest = active && (active.kind !== 'host' || status.hostAvailable);
            // On first use the auxiliary actions sit beside the sign-in methods.
            // Once connected, keep them accessible without reopening the form.
            const toolClass = accounts.length ? 'dcad-btn' : 'dcad-btn-xs';
            const tools = h(React.Fragment, null, !accounts.length || canTest ? h('button', { type: 'button', className: toolClass, disabled,
                onClick: refresh }, t(busy === '/status' ? 'office.loading' : 'chip.refresh')) : null, status.hostAvailable && !linked ? h('button', { type: 'button', className: toolClass, disabled,
                onClick: () => saveConnection('/accounts/connect', {}, 'office.linked') }, t('office.link')) : null);
            return h('div', { className: 'dcad-page', 'aria-busy': !!busy }, h(AccountFeedback, { notice: rowNotice || loginResult ? null : result }), showSetup ? h(StartChat, { models: officeCatalog(status, active), office: true, close, navigate }) : null, accounts.length ? h(AccountPool, {
                view: { office: true, accounts, lastRequest: status.lastRequest }, threshold, now, anyBusy: disabled,
                rowAction, rowNotice, autoSwitch: status.autoSwitch, routingSaving: busy === '/preferences',
                toggleSwitch: gateways ? () => run('/preferences', { autoSwitch: !status.autoSwitch }, t('account.saved')) : null,
                onActivate: activate, onRename: rename, onRemove: remove,
                onUpdateCredentials: edit,
                creditStore: native ? officeThreshold : null,
                mode: native ? null : {
                    label: providerActions ? t('office.providerTools') : undefined,
                    note: t(active?.kind === 'host' ? 'office.hostScope' : 'office.gatewayScope'),
                    hint: active?.kind === 'host' ? t(providerActions ? 'office.providerHint' : 'office.managed') : null,
                },
                toolbar: {
                    claim: rewards ? {
                        label: busy.endsWith('/claim') ? 'pool.checkinClaiming' : checkedIn ? 'office.checkedIn' : 'office.claim',
                        disabled: checkedIn,
                        title: native ? t('office.currentRewards') : undefined,
                        onClick: () => native ? run('/claim', { id: active.id }, '', active.label) : run('/host/claim'),
                    } : null,
                    connection: !canTest
                        ? { label: busy === '/status' ? 'office.loading' : 'chip.refresh', onClick: refresh }
                        : { label: busy === '/test' ? 'account.testing' : 'account.test',
                            onClick: () => run('/test', { id: active.id, updatedAt: active.updatedAt }) },
                },
            }) : null, linked && !status.hostAvailable ? h('p', { className: 'dcad-hint' }, t('office.unavailable')) : null, status.lastError ? h('p', { role: 'status', className: 'dcad-msg dcad-msg-warn' }, t('office.error'), ' · ', status.lastError) : null, h('div', { className: 'dcad-account-tools' }, accounts.length ? h(AccountToolsBar, { expanded: open, setExpanded, disabled }, tools) : null, h(AccountEntry, {
                expanded: open, setExpanded: next => { if (accounts.length && !formOpen && !login)
                    setExpanded(next); },
                disabled: !!busy, title: !accounts.length ? t('office.start') : null,
                alternate: t('office.gateway'), alternateSelected: formOpen,
                onSelect: gateway => { if (gateway !== formOpen)
                    edit(gateway ? 'add' : null); },
                extra: accounts.length ? null : tools,
            }, formOpen ? h(OfficeAccountForm, { account: editing === 'add' ? null : editing, busy,
                onSave: body => saveConnection('/accounts/save', body, body.id ? 'pool.updated' : 'pool.added'),
                onCancel: () => edit(null) }) : h(BrowserAuthorization, {
                hint: t('office.sameAccount'),
                browserAuth: {
                    ...login, stage: login ? login.url ? 'waiting_browser' : 'opening' : loginResult ? notice.error ? 'failed' : 'cancelled' : 'idle',
                    error: loginResult?.text,
                },
                actionBusy: !!busy, startBrowser: () => signIn(), cancelBrowser: login?.cancel,
            }))), busy === '/accounts/connect' || busy === '/accounts/remove' || (!accounts.length && busy === '/status')
                ? h('p', { role: 'status', className: 'dcad-hint' }, t('office.loading')) : null);
        }
        /** Optional same-origin actions for a linked provider. Only numeric
         * aggregates leave this helper. Never surface provider errors or labels. */
        async function officeProviderAction(path, signal) {
            const root = document.baseURI ? new URL('api/officeace', document.baseURI).pathname : '/api/officeace';
            if (!/^\/[^/]/.test(root))
                throw new Error(t('office.providerError'));
            const post = path !== '/credits';
            const response = await requestRoute(path, {
                mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', signal,
                method: post ? 'POST' : 'GET', headers: post ? { 'content-type': 'application/json' } : { accept: 'application/json' },
                body: post ? '{}' : undefined,
            }, root);
            const rows = response?.accounts;
            if (response?.error || !Array.isArray(rows))
                throw new Error(t('office.providerError'));
            if (!rows.length)
                return { text: t('office.providerEmpty'), error: true };
            const claim = path === '/claim';
            let count = 0, amount = 0, already = 0;
            for (const row of rows) {
                if (claim && row?.kind === 'already') {
                    already++;
                    continue;
                }
                const value = claim ? row?.credit : row?.total;
                if ((claim ? row?.kind === 'claimed' : row?.ok === true) && Number.isFinite(value) && value >= 0) {
                    count++;
                    amount += value;
                }
            }
            const failed = rows.length - count - already;
            const text = t(claim ? 'office.claimTotals' : count ? 'office.creditTotals' : 'office.creditMissing')
                .replace('{count}', String(count)).replace('{amount}', formatCredits(amount))
                .replace('{already}', String(already)).replace('{failed}', String(failed));
            return { text, error: failed > 0 };
        }
        /** Both the sign-in page and its nested OAuth target must be on Huawei Cloud. */
        function officeLoginUrl(input) {
            if (typeof input !== 'string' || input.length > 16384 || /[\\\s]/.test(input))
                throw new Error();
            const login = new URL(input);
            const services = login.searchParams.getAll('service');
            if (services.length !== 1 || /[\\\s]/.test(services[0]))
                throw new Error();
            const authorize = new URL(services[0]);
            for (const url of [login, authorize]) {
                if (url.origin !== 'https://auth.huaweicloud.com' || url.username || url.password || url.hash)
                    throw new Error();
            }
            if (login.pathname !== '/authui/login.html' || authorize.pathname !== '/authui/v1/oauth2/authorize')
                throw new Error();
            return login.href;
        }
        function officeBalance(result) {
            if (result?.ok !== true || !Number.isFinite(result.credits) || result.credits < 0)
                throw new Error();
            return { remain: result.credits };
        }
        const officeChipListeners = new Set();
        const officeSwitchListeners = new Set();
        function officeChipsChanged(exclude) {
            for (const refresh of officeChipListeners) {
                if (refresh !== exclude)
                    refresh({ type: 'change' });
            }
        }
        const officeCreditKey = (id) => '/officeace/credits/' + id;
        function readOfficeBalance(id, signal, background = true) {
            return shareAccountRead(officeCreditKey(id), signal, background, request => postRoute('/officeace/credits', background ? { id, background: true } : { id }, { signal: request.signal }));
        }
        function OfficeDiagnostics({ active, status, account, statusError, busy, navigate, refresh, selectedHistory, onClearHistory, run, notice, reading }) {
            const [manualRefresh, setManualRefresh] = useState(false);
            useEffect(() => { setManualRefresh(false); }, [active]);
            const lastFailure = activityIssue(status.lastFailure);
            const failure = selectedHistory ?? lastFailure;
            const hostMissing = account?.kind === 'host' && !status.hostAvailable;
            const enabled = status.models.filter(model => model.compatible && model.enabled).length;
            const available = hostMissing || !account ? 0 : enabled;
            const source = ['host', 'native', 'gateway'].includes(account?.kind) ? account.kind : null;
            const sourceLabel = t(!source ? 'account.sourceNone' : source === 'native' ? 'office.native'
                : source === 'host' ? 'office.host' : 'office.custom');
            const readCredit = source === 'native';
            const credit = !reading?.creditStale && reading?.credit?.remain;
            const hasCredit = readCredit && Number.isFinite(credit);
            const creditFailed = readCredit && (reading?.creditFailed || reading?.creditStale);
            const syncFailed = notice?.path === '/refresh' && notice.error;
            const justSynced = notice?.path === '/refresh' && !notice.error;
            const summary = statusError ? 'diag.statusReadFailed' : !account ? 'office.noAccount'
                : hostMissing ? 'office.unavailable' : syncFailed ? 'diag.catalogIssue' : creditFailed ? 'diag.credit'
                    : hasCredit && credit <= 0 ? 'diag.currentInsufficient' : status.lastError ? 'office.checkConnection'
                        : available === 0 ? 'office.noSelection' : justSynced ? 'diag.ready' : 'diag.local';
            const timestamp = account?.refreshedAt ?? account?.updatedAt;
            const refreshedAt = Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp <= 8_640_000_000_000_000 ? timestamp : null;
            const action = busy === '/status' ? 'refresh' : busy === '/credits' ? 'credit' : busy === '/refresh' ? 'sync' : busy;
            const update = (kind = 'refresh') => {
                if (!active || busy)
                    return;
                setManualRefresh(kind === 'refresh');
                if (kind === 'refresh')
                    return refresh();
                if (!account || statusError || hostMissing)
                    return;
                if (kind === 'credit' && readCredit)
                    return run('/credits', { id: account.id });
                if (kind === 'sync')
                    return run('/refresh', { id: account.id, updatedAt: account.updatedAt }, t('diag.catalogSynced'));
            };
            const feedback = busy ? null : manualRefresh ? { kind: statusError ? 'warn' : 'success',
                text: t(statusError ? 'diag.incomplete' : 'diag.reloaded') }
                : notice?.path === '/credits' ? { kind: notice.error ? 'warn' : 'success',
                    text: t(notice.error ? 'credit.unavailable' : 'diag.creditDone') }
                    : notice?.path === '/refresh' ? { kind: notice.error ? 'error' : 'success',
                        text: t(notice.error ? 'models.refreshFailed' : 'diag.catalogSynced') } : null;
            const reportText = JSON.stringify({
                provider: OFFICEACE_PROVIDER_ID, pluginVersion: PACKAGE_VERSION,
                account: { source, count: status.accounts.length, hostMissing },
                catalog: { count: status.models.length, enabled, available, refreshedAt },
                hasError: Boolean(status.lastError || syncFailed || creditFailed), statusStale: Boolean(statusError), lastFailure,
                ...(selectedHistory ? { selectedActivity: selectedHistory } : {}),
            }, null, 2);
            // Only fixed labels and local counts belong here. The connection may contain
            // a private endpoint and an upstream error may quote request details.
            const rows = diagnosticRows({
                provider: OFFICEACE_PROVIDER_ID, connectionType: sourceLabel,
                gateway: readCredit ? t('diag.officeGateway') : source ? sourceLabel : '—',
                credentialPath: source && source !== 'host' ? 'officeace.json' : '—',
                source: !account ? null : justSynced ? 'gateway' : 'cache', count: status.models.length, refreshedAt,
                catalogError: syncFailed ? t('models.refreshFailed') : null,
                credentialError: hostMissing ? t('office.hostMissing') : null,
            });
            const modelIssue = failure?.action?.startsWith('models.') || failure?.action?.startsWith('catalog.');
            const needCatalog = hostMissing || !available || syncFailed;
            const catalogTitle = needCatalog ? 'diag.catalogIssue' : justSynced ? 'diag.catalogSynced' : 'diag.catalogCached';
            return h(DiagnosticsFrame, { active, busy: action, refresh: update, reportText, rows, statusError }, h(FeatureNotice, { notice: active ? feedback : null }), h(DiagnosticSummary, { busy: action, refresh: update, navigate, statusError,
                current: { ready: summary === 'diag.local' || summary === 'diag.ready', text: t(summary), canReadCredit: readCredit,
                    credit: hasCredit ? credit : null, hint: readCredit && !creditFailed ? t('diag.balancePending') : null },
                credential: { title: !source ? 'diag.notConfigured' : hostMissing ? 'diag.credentialIssue' : 'diag.configured',
                    label: account?.label, source: readCredit ? t('pool.title') : sourceLabel, manage: true },
                catalog: { title: catalogTitle, warning: needCatalog,
                    count: status.models.length, available, refreshedAt, sync: account && !hostMissing, manage: hostMissing },
            }), h(DiagnosticHistory, { failure, selectedHistory, onClearHistory, statusError, navigate,
                recentTitle: failure?.action && failure.action !== 'models.request' ? 'office.error' : 'diag.recent',
                advice: diagnosticAdvice(failure, failure?.action), manageModels: !hostMissing && modelIssue }));
        }
        function OfficeAceSettings({ hasProviderSection, subscribeModels, tab, setTab, draftStore, close }) {
            const { tabButtons, navigate, reviewActivity, selectedHistory, setSelectedHistory } = useSettingsNavigation(tab, setTab);
            const [status, setStatus] = useState(null);
            const [statusError, setStatusError] = useState(false);
            const [switchPending, setSwitchPending] = useState(false);
            const [editing, setEditing] = useState(null);
            const [busy, setBusy] = useState('');
            const [modelTesting, setModelTesting] = useState(false);
            const [catalogUpdate, setCatalogUpdate] = useState(0);
            const [notice, setNotice] = useState(null);
            const [reading, setReading] = useState(null);
            const request = useRef(null);
            const balanceRequest = useRef(null);
            const modelStatusRequest = useRef(null);
            const catalogStatusRequest = useRef(null);
            const catalogUpdateDue = useRef(false);
            const balanceDue = useRef(false);
            const statusGeneration = useRef(0);
            const active = status?.accounts.find(account => account.id === status.activeId);
            const activeIdRef = useRef(null);
            activeIdRef.current = active?.id ?? null;
            const nativeId = active?.kind === 'native' ? active.id : null;
            const balanceVisible = tab === 'account' || tab === 'diagnostics';
            const balanceTarget = useRef(null);
            balanceTarget.current = balanceVisible ? nativeId : null;
            const current = reading?.id === nativeId ? reading : null;
            const saveBalance = useCallback((id, credit) => {
                setReading(previous => ({ ...keepCredit(previous, { id, credit }), creditFailed: !credit }));
            }, []);
            const saveCheckin = useCallback((id, claimedAt) => {
                if (typeof claimedAt !== 'number' || !Number.isSafeInteger(claimedAt) || claimedAt <= 0)
                    return;
                setStatus(previous => {
                    const account = previous?.accounts.find(row => row.id === id);
                    if (!account || (account.claimedAt ?? 0) >= claimedAt)
                        return previous;
                    return { ...previous, accounts: previous.accounts.map(row => row === account ? { ...row, claimedAt } : row) };
                });
            }, []);
            const refreshBalance = useCallback(async (id) => {
                // A claim can finish after the balance panel has already unmounted.
                if (id !== balanceTarget.current)
                    return;
                if (request.current) {
                    balanceDue.current = true;
                    return;
                }
                if (balanceRequest.current)
                    return;
                balanceDue.current = false;
                const generation = statusGeneration.current;
                const controller = new AbortController();
                balanceRequest.current = controller;
                try {
                    const result = await readOfficeBalance(id, controller.signal);
                    if (!controller.signal.aborted) {
                        saveBalance(id, officeBalance(result));
                        saveCheckin(id, result.claimedAt);
                    }
                }
                catch (error) {
                    if (controller.signal.aborted)
                        return;
                    saveBalance(id);
                    // Another window may have switched accounts since the last poll.
                    if (error?.status === 409 && !request.current && generation === statusGeneration.current) {
                        try {
                            const latest = await getRoute('/officeace/status', { signal: controller.signal });
                            if (controller.signal.aborted || request.current || generation !== statusGeneration.current || !validOfficeStatus(latest))
                                return;
                            setStatusError(false);
                            setStatus(previous => previous?.activeId === id ? latest : previous);
                            if (latest.activeId !== id) {
                                setReading(previous => previous?.id === id ? null : previous);
                                setNotice(null);
                            }
                        }
                        catch { /* Keep the previous snapshot until the next refresh. */ }
                    }
                }
                finally {
                    if (balanceRequest.current === controller)
                        balanceRequest.current = null;
                }
            }, [saveBalance, saveCheckin]);
            const stopBalance = useCallback(() => {
                balanceDue.current = false;
                balanceRequest.current?.abort();
                balanceRequest.current = null;
            }, []);
            const refreshIntervalMs = pollInterval(status?.refreshIntervalMs);
            useEffect(() => {
                if (!nativeId || !balanceVisible)
                    return;
                void refreshBalance(nativeId);
                const timer = setInterval(() => void refreshBalance(nativeId), refreshIntervalMs);
                return () => { clearInterval(timer); stopBalance(); };
            }, [nativeId, tab, refreshIntervalMs, refreshBalance, stopBalance]);
            useEffect(() => {
                if (!busy && balanceDue.current && nativeId && balanceVisible)
                    void refreshBalance(nativeId);
            }, [busy, nativeId, balanceVisible, refreshBalance]);
            const [login, setLogin] = useState(null);
            // Serialize mutations, including the entire browser flow, so a delayed
            // response cannot restore a prior account's model selection.
            const run = useCallback(async (path, body, success = '', accountLabel = '') => {
                if (request.current)
                    return;
                const credits = path === '/credits' || path === '/claim';
                const upstream = path === '/host/credits' || path === '/host/claim';
                if (upstream && !hasProviderSection())
                    return;
                if (path === '/host/claim' && !window.confirm(t('office.claimConfirm')))
                    return;
                if (path === '/claim' && !window.confirm(t('office.claimCurrent').replace('{name}', () => accountLabel)))
                    return;
                if (modelStatusRequest.current) {
                    catalogUpdateDue.current = true;
                    setCatalogUpdate(current => current + 1);
                }
                modelStatusRequest.current?.abort();
                catalogStatusRequest.current?.abort();
                if (credits)
                    stopBalance();
                statusGeneration.current++;
                const controller = new AbortController();
                request.current = controller;
                setBusy(path);
                const target = { path, catalog: path === '/refresh' || path.startsWith('/models/'), upstream };
                setNotice(null);
                const applyStatus = (response, read = false) => {
                    if (!validOfficeStatus(response))
                        throw new Error(t('request.invalidResponse'));
                    if (!read && target.catalog && response.activeId !== body.id)
                        throw new Error(t('diag.stale'));
                    setStatusError(false);
                    setStatus(previous => ({
                        lastFailure: read ? undefined : previous?.lastFailure, ...response,
                        refreshIntervalMs: response.refreshIntervalMs ?? previous?.refreshIntervalMs,
                        refreshedFrom: !read && path === '/refresh' ? body.updatedAt : undefined,
                    }));
                    setReading(previous => previous?.id === response.activeId ? previous : null);
                };
                try {
                    if (upstream) {
                        const result = await officeProviderAction(path === '/host/credits' ? '/credits' : '/claim', controller.signal);
                        if (!controller.signal.aborted)
                            setNotice({ ...target, ...result });
                        return;
                    }
                    const options = { signal: controller.signal };
                    const response = body ? await postRoute('/officeace' + path, body, options) : await getRoute('/officeace' + path, options);
                    if (controller.signal.aborted)
                        return;
                    if (!response?.ok)
                        throw new Error(response?.error || t('office.failed'));
                    if (path === '/test') {
                        const { id, updatedAt, compatibleCount, modelCount } = response;
                        if (id !== body.id || updatedAt !== body.updatedAt || !Number.isSafeInteger(modelCount) || modelCount < 1
                            || !Number.isSafeInteger(compatibleCount) || compatibleCount < 0 || compatibleCount > modelCount) {
                            throw new Error(t('request.invalidResponse'));
                        }
                        setNotice({ ...target, text: t('office.tested').replace('{total}', String(modelCount)).replace('{count}', String(compatibleCount)) });
                        return response;
                    }
                    if (credits) {
                        if (path === '/credits')
                            saveBalance(body.id, officeBalance(response));
                        else {
                            if (typeof response.already !== 'boolean' || !Number.isFinite(response.claimed) || response.claimed < 0)
                                throw new Error();
                            if (!response.already) {
                                setReading(previous => previous?.id === body.id && previous.credit
                                    ? { ...previous, creditStale: true } : previous);
                            }
                        }
                        saveCheckin(body.id, response.claimedAt ?? (path === '/claim' && !response.already ? Date.now() : undefined));
                        const message = path === '/credits' ? t('diag.creditDone') : t(response.already ? 'office.already' : 'office.claimed')
                            .replace('{amount}', formatCredits(response.claimed));
                        setNotice({ ...target, text: message });
                        return response;
                    }
                    applyStatus(response, path === '/status');
                    if (path.startsWith('/accounts/') || (path === '/status' && success))
                        officeChipsChanged();
                    if (path === '/accounts/save')
                        setEditing(null);
                    if (success)
                        setNotice({ ...target, text: success });
                    return response;
                }
                catch (error) {
                    if (!controller.signal.aborted) {
                        if ((target.catalog || path === '/preferences' || path === '/test' || path.startsWith('/accounts/') || path === '/credits' || path === '/claim') && error?.status === 409) {
                            // Never repeat the original write or probe against a new revision.
                            let message = t('office.changed');
                            try {
                                const latest = await getRoute('/officeace/status', { signal: controller.signal });
                                if (controller.signal.aborted)
                                    return;
                                applyStatus(latest, true);
                                if (path === '/accounts/save' && body.id)
                                    setEditing(null);
                            }
                            catch {
                                if (controller.signal.aborted)
                                    return;
                                setStatusError(true);
                                message = t('office.reloadFailed');
                            }
                            setNotice({ ...target, text: message, error: true });
                            return { ok: false, error: message };
                        }
                        if (path === '/status')
                            setStatusError(true);
                        const text = upstream ? t('office.providerError') : credits ? t('office.creditsFailed')
                            : path === '/status' && success ? t('office.authRefreshFailed') : String(error.message || t('office.failed'));
                        if (credits)
                            saveBalance(body.id);
                        const message = body?.apiKey && text.includes(body.apiKey) ? t('office.failed') : text;
                        setNotice({ ...target, text: message, error: true });
                        return { ok: false, error: message };
                    }
                }
                finally {
                    if (request.current === controller) {
                        request.current = null;
                        setBusy('');
                        if (path === '/claim' && !controller.signal.aborted) {
                            // A shared poll begun before the claim cannot include the reward.
                            accountReads.delete(officeCreditKey(body.id));
                            officeChipsChanged();
                            void refreshBalance(body.id);
                        }
                    }
                }
            }, [hasProviderSection, refreshBalance, saveBalance, saveCheckin, stopBalance]);
            const refreshTestedModels = useCallback(async (account, acceptChanges = false) => {
                if (request.current)
                    return;
                const accountId = account?.id ?? null;
                catalogUpdateDue.current = false;
                modelStatusRequest.current?.abort();
                const controller = new AbortController();
                modelStatusRequest.current = controller;
                const generation = statusGeneration.current;
                try {
                    const response = await getRoute('/officeace/status', { signal: controller.signal });
                    if (controller.signal.aborted || request.current || generation !== statusGeneration.current || !validOfficeStatus(response)
                        || !acceptChanges && (response.activeId !== accountId
                            || response.accounts.find(row => row.id === accountId)?.updatedAt !== account?.updatedAt))
                        return;
                    setStatus(previous => (previous?.activeId ?? null) === accountId && previous?.accounts.find(row => row.id === accountId)?.updatedAt === account?.updatedAt
                        ? { ...response, refreshIntervalMs: response.refreshIntervalMs ?? previous?.refreshIntervalMs } : previous);
                    if (response.activeId !== accountId) {
                        setReading(previous => previous?.id === response.activeId ? previous : null);
                        setNotice(null);
                    }
                }
                catch { /* Keep the current draft and test results until a later status read. */ }
                finally {
                    if (modelStatusRequest.current === controller)
                        modelStatusRequest.current = null;
                }
            }, []);
            useEffect(() => subscribeModels?.(OFFICEACE_PROVIDER_ID, () => {
                catalogUpdateDue.current = true;
                setCatalogUpdate(current => current + 1);
            }), [subscribeModels]);
            useEffect(() => {
                if (!catalogUpdateDue.current || busy || modelTesting || request.current)
                    return;
                void refreshTestedModels(active, true);
            }, [catalogUpdate, busy, modelTesting, active?.id, active?.kind, active?.updatedAt, refreshTestedModels]);
            useEffect(() => {
                if (active?.kind !== 'native' || status?.modelsLoading !== true || busy)
                    return;
                const controller = new AbortController();
                catalogStatusRequest.current = controller;
                const generation = statusGeneration.current;
                const accountId = active.id;
                let timer;
                const deadline = setTimeout(() => {
                    if (controller.signal.aborted)
                        return;
                    controller.abort();
                    if (request.current || generation !== statusGeneration.current || activeIdRef.current !== accountId)
                        return;
                    setStatus(previous => previous?.activeId === accountId ? { ...previous, modelsLoading: false } : previous);
                    setNotice({ path: '/status', catalog: true, error: true, text: t('request.timeout') });
                }, 45_000);
                const poll = async () => {
                    if (controller.signal.aborted || request.current || generation !== statusGeneration.current)
                        return;
                    try {
                        const response = await getRoute('/officeace/status', { signal: controller.signal });
                        if (controller.signal.aborted || request.current || generation !== statusGeneration.current
                            || !validOfficeStatus(response))
                            return;
                        // Another window can switch accounts while this catalog is being
                        // verified. Reconcile its valid snapshot instead of waiting until
                        // the old account's verification deadline expires.
                        setStatus(previous => previous?.activeId === accountId
                            ? { ...response, refreshIntervalMs: response.refreshIntervalMs ?? previous.refreshIntervalMs } : previous);
                        if (response.activeId !== accountId) {
                            setReading(previous => previous?.id === response.activeId ? previous : null);
                            setNotice(null);
                        }
                        if (response.modelsLoading !== true)
                            return;
                    }
                    catch {
                        if (controller.signal.aborted)
                            return;
                    }
                    timer = setTimeout(poll, 1000);
                };
                timer = setTimeout(poll, 1000);
                return () => {
                    clearTimeout(timer);
                    clearTimeout(deadline);
                    controller.abort();
                    if (catalogStatusRequest.current === controller)
                        catalogStatusRequest.current = null;
                };
            }, [active?.id, active?.kind, status?.modelsLoading, busy]);
            useEffect(() => {
                void run('/status');
                const switched = () => {
                    stopBalance();
                    setReading(null);
                    setSwitchPending(true);
                };
                officeSwitchListeners.add(switched);
                return () => {
                    officeSwitchListeners.delete(switched);
                    request.current?.abort();
                    request.current = null;
                    modelStatusRequest.current?.abort();
                    catalogStatusRequest.current?.abort();
                };
            }, [run, stopBalance]);
            // A switch can land during a save, login or an older status read.
            // Reconcile with the server once the current operation has settled.
            useEffect(() => {
                if (!switchPending || busy || request.current)
                    return;
                setSwitchPending(false);
                void run('/status');
            }, [switchPending, busy, run]);
            useEffect(() => {
                if (tab === 'diagnostics')
                    void run('/status');
            }, [tab, run]);
            const refreshStatus = async (success = '', includeHost = false) => {
                const response = await run('/status', undefined, success);
                const next = response?.accounts?.find(account => account.id === response.activeId);
                if (next?.kind === 'native' && next.id === nativeId) {
                    stopBalance();
                    void refreshBalance(next.id);
                }
                else if (includeHost && next?.kind === 'host' && response.hostAvailable && hasProviderSection()) {
                    await run('/host/credits');
                }
            };
            const signIn = async () => {
                if (request.current)
                    return;
                const controller = new AbortController();
                const { signal } = controller;
                request.current = controller;
                setBusy('/auth/start');
                setNotice(null);
                const desktop = window.location?.protocol === 'dsh-app:';
                let popup = null;
                if (!desktop) {
                    try {
                        popup = window.open('about:blank', '_blank');
                        if (popup)
                            popup.opener = null;
                    }
                    catch { /* The validated URL remains available as a link. */ }
                }
                const closeBlank = () => { try {
                    if (popup?.location.href === 'about:blank')
                        popup.close();
                }
                catch { } };
                let sessionId = '';
                let timer;
                const cancelSession = () => {
                    closeBlank();
                    clearInterval(timer);
                    if (sessionId)
                        void postRoute('/officeace/auth/cancel', { sessionId }).catch(() => { });
                };
                signal.addEventListener('abort', cancelSession, { once: true });
                const stop = (key) => {
                    if (request.current !== controller || signal.aborted)
                        return;
                    controller.abort();
                    request.current = null;
                    setBusy('');
                    setLogin(null);
                    setNotice({ catalog: false, error: key !== 'auth.cancelled', text: t(key) });
                };
                const cancel = () => stop('auth.cancelled');
                const fail = (code) => {
                    // Do not echo upstream messages, URLs, or authorization state.
                    switch (code) {
                        case 'no_subscription': return stop('office.noSubscription');
                        case 'different_account': return stop('office.differentAccount');
                        case 'unsupported_gateway': return stop('office.unsupportedGateway');
                        case 'timeout': return stop('auth.timeout');
                        default: return stop('auth.failed');
                    }
                };
                setLogin({ url: '', blocked: false, cancel });
                try {
                    // Read even a late start reply so a cancelled/unmounted page can
                    // release the session without ever opening its authorization URL.
                    const result = await postRoute('/officeace/auth/start', {});
                    if (typeof result?.sessionId === 'string' && result.sessionId.length <= 256)
                        sessionId = result.sessionId;
                    if (signal.aborted) {
                        cancelSession();
                        return;
                    }
                    if (result?.ok !== true || !sessionId || typeof result.opened !== 'boolean')
                        return fail(result?.code);
                    const expiresAt = Math.min(Date.now() + 600000, Number.isFinite(result.expiresAt) ? result.expiresAt : Infinity);
                    if (Date.now() >= expiresAt)
                        return fail('timeout');
                    const url = officeLoginUrl(result.loginUrl);
                    let blocked = false;
                    try {
                        if (result.opened)
                            closeBlank();
                        else if (popup && !popup.closed)
                            popup.location.href = url;
                        else {
                            window.open(url, '_blank', 'noopener,noreferrer');
                            blocked = !desktop;
                        }
                    }
                    catch {
                        blocked = true;
                        closeBlank();
                    }
                    setLogin({ url, blocked, cancel });
                    let polling = false;
                    const poll = async () => {
                        if (signal.aborted || request.current !== controller)
                            return;
                        if (Date.now() >= expiresAt)
                            return fail('timeout');
                        if (polling)
                            return;
                        polling = true;
                        try {
                            const reply = await postRoute('/officeace/auth/poll', { sessionId }, { signal });
                            if (signal.aborted)
                                return;
                            if (reply?.ok !== true || !['pending', 'complete'].includes(reply.stage)) {
                                return fail(reply?.code);
                            }
                            if (reply.stage === 'pending')
                                return;
                            clearInterval(timer);
                            signal.removeEventListener('abort', cancelSession);
                            request.current = null;
                            setLogin(null);
                            void refreshStatus(t('office.authorized'));
                        }
                        catch (error) {
                            fail(error?.code);
                        }
                        finally {
                            polling = false;
                        }
                    };
                    timer = setInterval(poll, 2000);
                }
                catch (error) {
                    fail(error?.code);
                }
            };
            const linked = status?.accounts.some(account => account.kind === 'host');
            const gateways = status?.accounts.some(account => account.kind === 'gateway');
            const formOpen = editing !== null;
            const providerActions = active?.kind === 'host' && status.hostAvailable && hasProviderSection();
            const edit = (account) => { setEditing(account); setNotice(null); };
            const accountsPanel = status && h(OfficeAccountsTab, {
                status, active, linked, gateways, busy, notice, editing, login, formOpen, providerActions,
                edit, run, signIn, reading: current, refresh: () => refreshStatus('', true), close, navigate,
            });
            const modelAccount = formOpen ? undefined : active;
            const modelView = useMemo(() => status && officeCatalog(status, modelAccount), [status, modelAccount]);
            const modelRows = useModelTabRows(modelView?.models);
            const modelsPanel = status && h(ModelsTab, {
                key: modelAccount?.id ?? 'setup', models: modelView, available: modelRows, accountLabel: modelAccount?.label,
                draftStore, active: tab === 'models', onRefresh: () => {
                    // A switch to another account remounts ModelsTab during this read.
                    const reload = run('/status');
                    setNotice({ path: '/models/test', catalog: true, error: true, text: t('office.conflict') });
                    return reload;
                },
                office: {
                    account: modelAccount, busy, run, refreshedFrom: status.refreshedFrom,
                    initialNotice: notice?.catalog && notice.error ? { kind: 'error', text: notice.text } : null,
                    unavailable: modelAccount?.kind === 'host' && !status.hostAvailable,
                    setup: modelAccount ? null : {
                        message: t(formOpen ? 'office.finishEdit' : 'office.noAccount'), manage: () => navigate('account'),
                    },
                    onTestStart: () => {
                        // A pushed read begun before this batch must not change its reviewed
                        // targets. Keep its pending update until the test finishes.
                        if (modelStatusRequest.current)
                            catalogUpdateDue.current = true;
                        modelStatusRequest.current?.abort();
                        setModelTesting(true);
                        setReading(previous => previous && { ...previous, creditStale: !!previous.credit });
                        setNotice(previous => previous?.path === '/credits' || previous?.path === '/host/credits' || previous?.path === '/models/test' ? null : previous);
                    },
                    onTestEnd: () => setModelTesting(false),
                    // A deferred push can include a newer revision from another window.
                    // Let this final read consume that update before clearing its flag.
                    onTestComplete: () => refreshTestedModels(modelAccount, catalogUpdateDue.current),
                },
            });
            const refresh = () => refreshStatus();
            const pending = status ? {} : { error: notice?.text, retry: refresh };
            return h(SettingsTabs, { tab, setTab, tabButtons, tabs: [
                    { id: 'account', count: status?.accounts.length ?? null, content: accountsPanel, ...pending },
                    { id: 'models', count: modelRows?.length ?? null, content: modelsPanel, ...pending },
                    { id: 'activity', count: null, content: h(ActivityTab, { office: true, active: tab === 'activity',
                            onReview: reviewActivity, onClear: () => {
                                setSelectedHistory(null);
                                setStatus(current => current && { ...current, lastFailure: undefined });
                            } }) },
                    { id: 'diagnostics', count: null, ...pending, content: status && h(OfficeDiagnostics, { active: tab === 'diagnostics', status,
                            account: active, statusError, busy, navigate, refresh, run, notice, reading: current, selectedHistory, onClearHistory: () => setSelectedHistory(null) }) },
                ] });
        }
        // ── the settings page ──────────────────────────────────────────────────
        function useSettingsNavigation(tab, setTab) {
            const tabButtons = useRef({});
            const [selectedHistory, setSelectedHistory] = useState(null);
            const navigate = id => { setTab(id); tabButtons.current[id]?.focus(); };
            useEffect(() => {
                if (tab !== 'diagnostics')
                    setSelectedHistory(null);
            }, [tab]);
            const reviewActivity = entry => {
                setSelectedHistory(activityIssue({
                    action: entry.action, at: entry.at, reason: entry.details?.reason, phase: entry.details?.phase,
                }));
                navigate('diagnostics');
            };
            return { tabButtons, navigate, reviewActivity, selectedHistory, setSelectedHistory };
        }
        function SettingsTabs({ tab, setTab, tabs, tabButtons }) {
            const panelId = React.useId();
            return h(React.Fragment, null, h('div', { role: 'tablist', className: 'dcad-tabs', 'aria-label': t('nav.label') }, ...tabs.map(({ id, count }, index) => h('button', {
                key: id,
                type: 'button',
                role: 'tab',
                id: `${panelId}-tab-${id}`,
                ref: (button) => { tabButtons.current[id] = button; },
                'aria-selected': tab === id,
                'aria-controls': `${panelId}-panel-${id}`,
                tabIndex: tab === id ? 0 : -1,
                className: `dcad-tab${tab === id ? ' dcad-tab-on' : ''}`,
                onClick: () => setTab(id),
                onFocus: (event) => event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' }),
                onKeyDown: (event) => {
                    let nextIndex;
                    switch (event.key) {
                        case 'ArrowRight':
                            nextIndex = (index + 1) % tabs.length;
                            break;
                        case 'ArrowLeft':
                            nextIndex = (index - 1 + tabs.length) % tabs.length;
                            break;
                        case 'Home':
                            nextIndex = 0;
                            break;
                        case 'End':
                            nextIndex = tabs.length - 1;
                            break;
                        default: return;
                    }
                    event.preventDefault();
                    const next = tabs[nextIndex].id;
                    setTab(next);
                    tabButtons.current[next]?.focus();
                },
            }, h('span', { className: 'dcad-tab-content' }, h(SettingsTabIcon, { kind: id }), h('span', null, t(`tab.${id}`)), id === 'account' || id === 'models'
                ? h('span', { className: 'dcad-tab-count' }, count == null ? '' : String(count)) : null)))),
            // Keep the panels mounted so navigation preserves edits and filters.
            ...tabs.map(({ id, content, error, retry }) => {
                return h('div', { key: id, role: 'tabpanel', id: `${panelId}-panel-${id}`, 'aria-labelledby': `${panelId}-tab-${id}`, hidden: tab !== id, tabIndex: 0 }, !content && id === 'diagnostics' ? h(DiagnosticsHeading) : null, content ?? h(Pending, { error, onRetry: retry }), content && error ? h('div', { className: 'dcad-section-error' }, h('p', { className: 'dcad-msg dcad-msg-error', role: 'alert' }, error), h('button', { type: 'button', className: 'dcad-btn', onClick: retry }, t('common.retry'))) : null);
            }));
        }
        const accountReads = new Map();
        function readAccountRoute(path, signal, background) {
            return shareAccountRead(path, signal, background, request => path === '/accounts'
                ? getRoute('/accounts', { signal: request.signal })
                : getRoute('/account', { signal: request.signal }));
        }
        function shareAccountRead(path, signal, background, start) {
            if (signal.aborted)
                return Promise.reject(signal.reason);
            let read = accountReads.get(path);
            if (!read || (!background && !read.refreshing)) {
                const request = new AbortController();
                const result = start(request);
                const next = { request, result, readers: 0, refreshing: !background };
                accountReads.set(path, next);
                // An action can notify every composer and reload settings in the same
                // turn. A later action must always read again, even during a slow poll.
                if (!background)
                    void Promise.resolve().then(() => { next.refreshing = false; });
                const finish = () => { if (accountReads.get(path) === next)
                    accountReads.delete(path); };
                void result.then(finish, finish);
                read = next;
            }
            const shared = read;
            shared.readers++;
            return new Promise((resolve, reject) => {
                const abort = () => {
                    if (--shared.readers === 0) {
                        if (accountReads.get(path) === shared)
                            accountReads.delete(path);
                        shared.request.abort();
                    }
                    reject(signal.reason);
                };
                signal.addEventListener('abort', abort, { once: true });
                shared.result.then(resolve, reject).then(() => signal.removeEventListener('abort', abort));
            });
        }
        // The default resolver can return a different identity from the one that
        // serves new chats. Older hosts omit the snapshot, so wait for the pool.
        function isServingAccount(reply) {
            const { activeId, routing } = reply?.routingSnapshot ?? {};
            if (!reply?.ok || reply.stale || !routing)
                return false;
            if (routing.environmentOverride)
                return reply.source === 'env';
            if (!activeId)
                return activeId === null && !routing.enabled && reply.source === 'codearts';
            if (reply.source !== 'file' || reply.accountId !== activeId)
                return false;
            if (!routing.enabled)
                return true;
            if (!Array.isArray(routing.candidateIds) || !Array.isArray(routing.memberIds) ||
                !routing.memberIds.includes(activeId) || !Array.isArray(routing.cooldowns))
                return false;
            const now = Date.now();
            const cooling = new Set(routing.cooldowns.filter(item => item.until > now).map(item => item.id));
            return routing.candidateIds.find(id => !cooling.has(id)) === activeId;
        }
        /** The mounted settings page owns all polls, cancellations and snapshot updates. */
        function useCodeArtsData(tab) {
            const [data, setData] = useState({});
            const [errors, setErrors] = useState({});
            const requests = useRef(new Map());
            const modelView = useRef({ expanded: tab === 'models' });
            const loadRoute = useCallback(async (path, background = false, creditTarget = null) => {
                const previous = requests.current.get(path);
                if (previous && background)
                    return false;
                previous?.abort();
                const controller = new AbortController();
                requests.current.set(path, controller);
                const publish = value => setData(current => {
                    const next = value ? mergeCredits(path, current[path], value) : staleCredits(path, current[path]);
                    if (!creditTarget?.id || current['/accounts'] !== creditTarget.pool) {
                        return current[path] === next ? current : { ...current, [path]: next };
                    }
                    return { ...current, [path]: next, '/accounts': syncPoolBalance(creditTarget.pool, creditTarget.id, value) };
                });
                try {
                    const value = await (path === '/account' || path === '/accounts'
                        ? readAccountRoute(path, controller.signal, background)
                        : path === '/models' ? readModels(modelView.current, controller.signal, background)
                            : getRoute(path, { signal: controller.signal }));
                    if (controller.signal.aborted)
                        return false;
                    if (!value || (path !== '/account' && value.ok !== true)) {
                        throw new Error(value?.error ?? t('common.retryHint'));
                    }
                    setErrors((current) => current[path] ? { ...current, [path]: null } : current);
                    publish(value);
                    return !creditTarget || (value.ok && !value.stale &&
                        (!creditTarget.id || value.accountId === creditTarget.id) && Number.isFinite(value.credit?.remain));
                }
                catch (error) {
                    if (!controller.signal.aborted) {
                        publish(null);
                        setErrors((current) => ({ ...current, [path]: `${path}：${error.message}` }));
                    }
                    return false;
                }
                finally {
                    if (requests.current.get(path) === controller)
                        requests.current.delete(path);
                }
            }, []);
            const loadAll = useCallback((background = false) => Promise.all(['/status', '/models', '/account', '/accounts'].map((path) => loadRoute(path, background))), [loadRoute]);
            const checkin = useCheckin(loadAll);
            const loadModels = useCallback(() => loadRoute('/models'), [loadRoute]);
            // Upgrade the same request slot once. A late summary must never replace
            // an editor snapshot, even if the first tab switch races initial loading.
            useEffect(() => {
                if (tab !== 'models' || modelView.current.expanded)
                    return;
                modelView.current.expanded = true;
                void loadModels();
            }, [tab, loadModels]);
            const refreshModels = useCallback(() => {
                void loadRoute('/status', true);
                return loadModels();
            }, [loadModels, loadRoute]);
            useEffect(() => {
                void loadAll(true);
                const activeRequests = requests.current;
                return () => {
                    for (const controller of activeRequests.values())
                        controller.abort();
                    activeRequests.clear();
                };
            }, [loadAll]);
            const status = data['/status'];
            const refreshIntervalMs = pollInterval(status?.settings?.refreshIntervalMs);
            useEffect(() => {
                const timer = setInterval(() => void loadAll(true), refreshIntervalMs);
                return () => clearInterval(timer);
            }, [loadAll, refreshIntervalMs]);
            const models = data['/models'];
            const account = data['/account'];
            const pool = data['/accounts'];
            useEffect(() => {
                if (!models?.loading)
                    return;
                // A failed read keeps the previous snapshot. Keep polling until the
                // Host finishes discovery; loadRoute skips ticks during another read.
                const timer = setInterval(() => void loadRoute('/models', true), 1200);
                return () => clearInterval(timer);
            }, [models?.loading, loadRoute]);
            const onActivated = useCallback(result => {
                if (result.routing)
                    setData(current => ({ ...current, '/accounts': switchedPool(current['/accounts'], result) }));
            }, []);
            useEffect(() => {
                if (tab === 'diagnostics')
                    void loadRoute('/status', true);
            }, [tab, loadRoute]);
            const onReadCredit = async (id, fromPool) => {
                if (!fromPool)
                    return loadRoute('/account', false, { id, pool });
                const result = await postRoute('/accounts/check', { id }).catch(() => null);
                const row = result?.ok && result.account?.id === id ? result.account : null;
                // Do not overwrite a newer pool snapshot after a switch or reload.
                setData(current => {
                    if (current['/accounts'] !== pool)
                        return current;
                    const accounts = pool.accounts.map(previous => {
                        if (previous.id !== id)
                            return previous;
                        if (row)
                            return keepCredit(previous, { ...row, inPool: previous.inPool });
                        return { ...previous, creditStale: !!previous.credit, health: { state: 'unknown' }, checkin: null };
                    });
                    return { ...current, '/accounts': { ...pool, accounts } };
                });
                return !!row && !row.stale && Number.isFinite(row.credit?.remain);
            };
            return { data, errors, status, account, pool, models, checkin, onActivated, onReadCredit, loadAll, loadRoute, loadModels, refreshModels };
        }
        function CodeArtsSettings({ close, tab, setTab, draftStore }) {
            const { tabButtons, navigate, reviewActivity, selectedHistory, setSelectedHistory } = useSettingsNavigation(tab, setTab);
            const { data, errors, status, account, pool, models, checkin, onActivated, onReadCredit, loadAll, loadRoute, loadModels, refreshModels } = useCodeArtsData(tab);
            const modelRows = useModelTabRows(models?.models);
            const source = models?.testSource ?? account?.source ?? status?.credential?.source;
            const testId = models?.testAccountId ?? account?.accountId;
            const accountLabel = source === 'env' ? t('start.env') : source === 'codearts' ? t('start.desktop')
                : models?.testAccountLabel !== undefined ? models.testAccountLabel
                    : errors['/accounts'] ? null : pool?.accounts?.find(row => testId ? row.id === testId : row.active)?.label;
            const loadingBalance = !pool && !errors['/accounts'] && isServingAccount(account) && !account.creditStale &&
                Number.isFinite(account.credit?.remain) ? h('div', { className: 'dcad-card', role: 'status' }, h('p', null, t('diag.balance').replace('{amount}', formatCredits(account.credit.remain))), h('p', { className: 'dcad-hint' }, t('pool.title'), ' · ', t('common.loading'))) : null;
            const tabs = [
                { id: 'account', count: Array.isArray(pool?.accounts) ? pool.accounts.length : null, paths: ['/accounts'], content: pool
                        ? h(AccountTab, { status, pool, checkin, account, models, close, navigate, onActivated, onChanged: loadAll }) : loadingBalance },
                { id: 'models', count: modelRows?.length ?? models?.editorTotal ?? models?.counts?.total ?? null, paths: ['/models'],
                    content: models?.models && h(ModelsTab, {
                        key: models.scope ?? 'unscoped', models, available: modelRows, accountLabel, draftStore, onRefresh: refreshModels,
                        onSaved: loadModels, active: tab === 'models',
                    }) },
                { id: 'activity', count: null, paths: [], content: h(ActivityTab, { active: tab === 'activity', onReview: reviewActivity, onClear: () => loadRoute('/status') }) },
                { id: 'diagnostics', count: null, paths: ['/status', '/account'], content: status && h(DiagnosticsTab, {
                        active: tab === 'diagnostics', status, statusError: errors['/status'], account, pool, models: errors['/models'] ? null : models, checkin, accountError: errors['/account'], poolError: errors['/accounts'], navigate, onRefresh: loadAll,
                        onActivated, selectedHistory, onClearHistory: () => setSelectedHistory(null),
                        onReadCredit,
                    }) },
            ];
            return h(SettingsTabs, { tab, setTab, tabButtons, tabs: tabs.map(({ paths, ...panel }) => ({
                    ...panel,
                    error: paths.map(path => errors[path]).filter(Boolean).join('；'),
                    retry: () => Promise.all(paths.filter(path => !data[path] || errors[path]).map(path => loadRoute(path))),
                })) });
        }
        let settingsTarget;
        const settingsListeners = new Set();
        function requestSettings(provider, tab) {
            settingsTarget = { provider, tab, until: Date.now() + 2000 };
            for (const navigate of settingsListeners)
                navigate(settingsTarget);
        }
        function ProviderModelSummary({ provider, subscribe, onManage }) {
            const office = provider === OFFICEACE_PROVIDER_ID;
            const [models, setModels] = useState(undefined);
            useEffect(() => {
                let request;
                let retry;
                const load = async () => {
                    clearTimeout(retry);
                    request?.abort();
                    request = new AbortController();
                    const { signal } = request;
                    try {
                        const value = await getRoute(office ? '/officeace/status' : '/models?view=summary', { signal });
                        if (signal.aborted)
                            return;
                        if (!office && value?.ok && value.counts) {
                            if (!validCounts(value.counts))
                                throw new Error(t('request.invalidResponse'));
                        }
                        else if (value?.ok !== true || !Array.isArray(value.models) || !value.models.every(model => typeof model?.id === 'string')
                            || (value.enabledIds != null && !Array.isArray(value.enabledIds))) {
                            setModels(null);
                            return;
                        }
                        let loading = value.loading === true;
                        if (office) {
                            if (!validOfficeStatus(value)) {
                                setModels(null);
                                return;
                            }
                            const account = value.accounts?.find(row => row.id === value.activeId);
                            const unavailable = !account || account.kind === 'host' && !value.hostAvailable;
                            const catalog = officeCatalog(value, account);
                            loading = catalog.loading === true;
                            setModels({ ...catalog, unavailable });
                        }
                        else
                            setModels(value);
                        // Finishing a sync with an identical roster emits no change event.
                        if (loading)
                            retry = setTimeout(load, 1200);
                    }
                    catch {
                        if (!signal.aborted)
                            setModels(null);
                    }
                };
                const unsubscribe = subscribe(provider, () => { setModels(undefined); void load(); });
                void load();
                return () => {
                    unsubscribe?.();
                    clearTimeout(retry);
                    request.abort();
                };
            }, [subscribe, provider, office]);
            const summary = () => {
                if (models === undefined || models?.loading)
                    return t('start.syncing');
                if (!models || models.unavailable)
                    return t('models.providerUnavailable');
                if (models.providerEnabled === false)
                    return t('start.disabled');
                if (models.source === 'fallback')
                    return t('start.unconfirmed');
                const counts = catalogCounts(models);
                return [
                    t('models.providerCount').replace('{enabled}', String(counts.enabled)).replace('{total}', String(counts.total)),
                    counts.compatible === counts.enabled ? null : t('models.chatCount').replace('{count}', String(counts.compatible)),
                    models.source === 'cache' ? t('models.sourceCache') : null,
                    models.error ? t('models.refreshFailed') : null,
                ].filter(Boolean).join(' · ');
            };
            return h('div', { className: 'dcad-catalog-meta' }, h('span', { role: 'status' }, summary()), h('button', { type: 'button', className: 'dcad-btn-xs', onClick: onManage }, t('diag.models')));
        }
        function SettingsPage({ close, hasProviderSection, subscribeModels, updateNotice }) {
            const requested = settingsTarget && Date.now() < settingsTarget.until ? settingsTarget : null;
            const [office, setOffice] = useState(requested?.provider === OFFICEACE_PROVIDER_ID);
            // A channel switch keeps the current view. Only drafts and account data
            // are scoped to the provider, even if both use the same model IDs.
            const [tab, setTab] = useState(requested?.tab ?? 'account');
            useEffect(() => {
                settingsTarget = undefined;
                const navigate = (target) => {
                    setOffice(target.provider === OFFICEACE_PROVIDER_ID);
                    setTab(target.tab);
                };
                settingsListeners.add(navigate);
                return () => { settingsListeners.delete(navigate); };
            }, []);
            const draftStore = useRef(new Map());
            const officeDraftStore = useRef(new Map());
            return h('div', { className: 'dcad-page dcad-settings' }, h('header', { className: 'dcad-brand' }, h('div', { className: 'dcad-brand-main' }, h('img', { className: 'dcad-brand-icon', src: NAV_ICON, alt: '' }), h('div', { className: 'dcad-brand-copy' }, h('h1', { className: 'dcad-brand-title' }, t('brand.title')), h('p', { className: 'dcad-brand-subtitle' }, t('brand.subtitle')))), h('div', { className: 'dcad-brand-actions' }, updateNotice, h(ProjectStarLink))), h('div', { role: 'group', className: 'dcad-filter-group dcad-channels', 'aria-label': t('channel.label') }, h('button', { type: 'button', className: 'dcad-filter dcad-channel', 'aria-pressed': !office, onClick: () => setOffice(false) }, t('channel.codearts')), h('button', { type: 'button', className: 'dcad-filter dcad-channel', 'aria-pressed': office, onClick: () => setOffice(true) }, t('channel.officeace'))),
            // Mount one channel at a time. Its request and polling effects end on switch.
            office ? h(OfficeAceSettings, { close, hasProviderSection, subscribeModels, tab, setTab, draftStore: officeDraftStore }) : h(CodeArtsSettings, { close, tab, setTab, draftStore }));
        }
        // ── the composer chip ──────────────────────────────────────────────────
        /**
         * The credit reading beside the composer.
         *
         * Rendered as a slot entry inside the composer dock, so it takes the
         * space the Host allocates instead of floating over other controls.
         */
        /**
         * Display names for reasoning levels.
         *
         * The picker already localises these via the adapter's reasoning metadata;
         * the model page printed the raw id, so the same level read `high` in one
         * place and 高 in the other.
         */
        const EFFORT_LABELS = {
            off: ['关闭', 'Off'],
            low: ['低', 'Low'],
            medium: ['中', 'Medium'],
            high: ['高', 'High'],
            max: ['最高', 'Max'],
            xhigh: ['极高', 'Extra high'],
        };
        /** One reasoning level in the active language, falling back to its id. */
        function effortLabel(id) {
            const pair = EFFORT_LABELS[id];
            if (!pair)
                return id;
            return isChinese() ? pair[0] : pair[1];
        }
        /** Credits with the grouping a balance deserves: 7,424.92. */
        function formatCredits(value) {
            const n = Number(value);
            if (!Number.isFinite(n))
                return '—';
            return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
        }
        /**
         * Which colour the row's dot takes.
         *
         * Red marks a known credential or balance problem. Amber marks a probe
         * error or unconfirmed health; healthy accounts need no extra status text.
         */
        function dotTone(account) {
            if (account.unavailable)
                return ' dcad-pop-dot-warn';
            if (account.balanceNote || (account.kind === 'native' && !account.credit))
                return ' dcad-pop-dot-idle';
            const state = account.health?.state;
            if (state === 'credentials' || state === 'insufficient')
                return ' dcad-pop-dot-bad';
            if (account.creditStale || account.error || (state && state !== 'available'))
                return ' dcad-pop-dot-warn';
            return ' dcad-pop-dot-ok';
        }
        function ComposerChip(props) {
            const threshold = useCreditThreshold();
            const [confirmedInfo, setAccountInfo] = useState(null);
            const [firstBalance, setFirstBalance] = useState(null);
            const accountInfo = confirmedInfo ?? firstBalance;
            const [open, setOpen] = useState(false);
            const [busy, setBusy] = useState(false);
            const pendingRead = useRef(null);
            const pendingRouting = useRef(null);
            const activating = useRef(false);
            const subscribed = useRef(false);
            const [now, setNow] = useState(Date.now());
            const [actionNotice, setActionNotice] = useState(null);
            const [switchingId, setSwitchingId] = useState(null);
            const [migrationBusy, setMigrationBusy] = useState(false);
            const [migrationError, setMigrationError] = useState(null);
            const migrationPending = useRef(false);
            // The picker's shared directory also resolves the default model before
            // a new session has recorded a selection. A null current selection stays
            // hidden while the directory loads; it must not revive an older route.
            const modelDirectory = props?.modelDirectory;
            const subscribeModel = useCallback((listener) => modelDirectory?.subscribe(listener) ?? (() => { }), [modelDirectory]);
            const readModel = useCallback(() => modelDirectory?.getSnapshot(), [modelDirectory]);
            const directory = useSyncExternalStore(subscribeModel, readModel);
            // Projection-only embeddings still work when no directory is supplied.
            const projection = typeof props?.useProjection === 'function' ? props.useProjection('modelSelection') : undefined;
            const selected = modelDirectory ? directory?.current : projection?.next ?? projection?.lastUsed;
            const selectedProvider = typeof selected?.provider === 'string' ? selected.provider : undefined;
            const openSettings = () => {
                requestSettings(selectedProvider, 'account');
                props?.openSettings?.();
            };
            const ownsSelection = selectedProvider === PROVIDER_ID;
            const latestSelection = useRef(selected);
            latestSelection.current = selected;
            const canMigrateSelection = selectedProvider === 'codearts' && typeof selected?.model === 'string' && selected.model.length > 0 && typeof props?.selectModel === 'function'
                && !directory?.pending && directory?.status !== 'selecting';
            useEffect(() => { setMigrationError(null); }, [selectedProvider, selected?.model, selected?.reasoningEffort]);
            const migrateSelection = useCallback(async () => {
                if (!canMigrateSelection || migrationPending.current)
                    return;
                const initialDirectory = props.modelDirectory?.getSnapshot();
                if (initialDirectory?.pending || initialDirectory?.status === 'selecting')
                    return;
                const previous = { ...selected };
                migrationPending.current = true;
                setMigrationBusy(true);
                setMigrationError(null);
                try {
                    const migration = await getRoute(`/models/migration?model=${encodeURIComponent(previous.model)}`);
                    // The Host keeps current unchanged while a newer selection is pending.
                    // A slower catalog check must not submit over that selection either.
                    const currentDirectory = props.modelDirectory?.getSnapshot();
                    if (currentDirectory?.pending || currentDirectory?.status === 'selecting')
                        return;
                    const current = props.modelDirectory ? currentDirectory?.current : latestSelection.current;
                    if (!current || current.provider !== previous.provider || current.model !== previous.model || current.reasoningEffort !== previous.reasoningEffort)
                        return;
                    if (migration.ok !== true || migration.provider !== PROVIDER_ID)
                        throw new Error('migration unavailable');
                    if (migration.available !== true) {
                        setMigrationError(t('migration.unavailable'));
                        return;
                    }
                    const result = await props.selectModel({ ...previous, provider: PROVIDER_ID });
                    if (result?.ok === false)
                        throw new Error('selection rejected');
                }
                catch {
                    setMigrationError(t('migration.failed'));
                }
                finally {
                    migrationPending.current = false;
                    setMigrationBusy(false);
                }
            }, [canMigrateSelection, selected, props?.modelDirectory, props?.selectModel]);
            const load = useCallback(async (background = false) => {
                if (!subscribed.current || (background && pendingRead.current))
                    return;
                pendingRouting.current?.abort();
                pendingRead.current?.abort();
                const request = new AbortController();
                pendingRead.current = request;
                setFirstBalance(null);
                const [accountR, poolR] = await Promise.allSettled([
                    readAccountRoute('/account', request.signal, background).then(reply => {
                        // The current balance can arrive well before the slowest backup.
                        // Keep it separate until the pool can confirm or supersede it.
                        if (!request.signal.aborted && isServingAccount(reply) && Number.isFinite(reply.credit?.remain)) {
                            setFirstBalance(reply);
                        }
                        return reply;
                    }),
                    readAccountRoute('/accounts', request.signal, background),
                ]);
                if (request.signal.aborted)
                    return;
                pendingRead.current = null;
                setFirstBalance(null);
                setNow(Date.now());
                setAccountInfo((previous) => {
                    const reply = accountR.status === 'fulfilled' ? accountR.value : null;
                    const pool = poolR.status === 'fulfilled' && poolR.value?.ok === true && Array.isArray(poolR.value.accounts) ? poolR.value : null;
                    const activeId = pool?.activeId ?? pool?.accounts.find(entry => entry.active)?.id;
                    // These routes may straddle a switch. A different active account or
                    // replaced credential invalidates even an otherwise successful read.
                    const source = reply?.source ?? previous?.source;
                    const id = reply?.accountId ?? previous?.accountId;
                    const row = pool?.accounts.find(entry => entry.id === id);
                    const obsolete = reply?.stale === true || (!pool && reply?.routingSnapshot && !isServingAccount(reply))
                        || ((!source || source === 'file') && id && pool &&
                            ((activeId && activeId !== id) || (source === 'file' && pool.activeId === null) || row?.stale === true ||
                                (row?.creditIdentity && reply?.creditIdentity && row.creditIdentity !== reply.creditIdentity)));
                    const account = obsolete ? { ok: false, stage: 'gateway' }
                        : reply?.ok === true || reply?.stage === 'credentials'
                            ? mergeCredits('/account', previous, reply)
                            : staleCredits('/account', previous) ?? { ok: false, stage: 'gateway' };
                    return {
                        ...account,
                        composerChip: reply?.composerChip ?? previous?.composerChip,
                        refreshIntervalMs: reply?.refreshIntervalMs ?? previous?.refreshIntervalMs,
                        pool: pool ? mergeCredits('/accounts', previous?.pool, pool) : obsolete ? null : staleCredits('/accounts', previous?.pool),
                        accountReadFailed: !!obsolete || reply?.ok !== true || !reply.credit,
                        poolReadFailed: !pool,
                    };
                });
            }, []);
            useEffect(() => {
                // Nothing is fetched while another provider is selected: the readout is
                // hidden then, and polling would ask the gateway on behalf of
                // every session in the app.
                if (!ownsSelection) {
                    setOpen(false);
                    return undefined;
                }
                subscribed.current = true;
                // Claiming a bonus on the settings page changes the balance; without
                // this the figure here would stay wrong until the next poll.
                const unsubscribe = onCreditsChanged(load);
                // An outstanding notification can already have started a fresh read.
                void load(true);
                return () => {
                    unsubscribe();
                    subscribed.current = false;
                    pendingRead.current?.abort();
                    pendingRead.current = null;
                    setFirstBalance(null);
                };
            }, [load, ownsSelection]);
            const refreshIntervalMs = pollInterval(accountInfo?.refreshIntervalMs);
            useEffect(() => {
                if (!ownsSelection || switchingId !== null)
                    return undefined;
                const timer = setInterval(() => void load(true), refreshIntervalMs);
                return () => clearInterval(timer);
            }, [load, ownsSelection, refreshIntervalMs, switchingId]);
            useEffect(() => {
                if (!open)
                    return undefined;
                setNow(Date.now());
                const timer = setInterval(() => setNow(Date.now()), 30000);
                return () => clearInterval(timer);
            }, [open]);
            // A panel opened just after a reply should show the newest selection,
            // without probing every account. A newer full read or switch always wins.
            useEffect(() => {
                const snapshot = accountInfo?.pool;
                if (!open || !ownsSelection || !snapshot?.routing || pendingRead.current || activating.current)
                    return;
                const controller = new AbortController();
                pendingRouting.current = controller;
                void getRoute('/accounts/routing', { signal: controller.signal }).then(result => {
                    if (!result.ok || !result.routing || controller.signal.aborted || pendingRead.current || activating.current)
                        return;
                    // A different window may enroll a new preferred member without
                    // changing the saved default. Routing needs the full store order.
                    const known = new Set(snapshot.accounts.map(row => row.id));
                    const missingAccount = (result.activeId && !known.has(result.activeId))
                        || result.routing.memberIds?.some(id => !known.has(id));
                    if (result.activeId !== snapshot.activeId || missingAccount) {
                        const pool = { ...snapshot, activeId: result.activeId, routing: result.routing,
                            accounts: !missingAccount && result.activeId
                                ? snapshot.accounts.map(row => ({ ...row, active: row.id === result.activeId })) : [] };
                        setAccountInfo(previous => previous?.pool !== snapshot ? previous : {
                            composerChip: previous.composerChip, refreshIntervalMs: previous.refreshIntervalMs,
                            ok: false, stage: 'gateway', pool: staleCredits('/accounts', pool),
                        });
                        setActionNotice(null);
                        void load(true);
                        return;
                    }
                    setAccountInfo(previous => previous?.pool !== snapshot ? previous : { ...previous, pool: { ...snapshot, routing: result.routing } });
                }).catch(() => { });
                return () => {
                    controller.abort();
                    pendingRouting.current = null;
                };
            }, [open, ownsSelection, load]);
            const cooldowns = accountInfo?.pool?.routing?.cooldowns;
            useEffect(() => {
                const until = Math.min(...(cooldowns ?? []).map(entry => entry.until).filter(until => until > now));
                if (!Number.isFinite(until))
                    return;
                const timer = setTimeout(() => setNow(Date.now()), Math.max(0, until - Date.now()));
                return () => clearTimeout(timer);
            }, [cooldowns, now]);
            const refresh = useCallback(async () => {
                setBusy(true);
                setActionNotice(null);
                try {
                    await load();
                }
                finally {
                    setBusy(false);
                }
            }, [load]);
            /** Move the pool to another account; the panel's rows call this. */
            const activateAccount = useCallback(async (account, undoToken = '') => {
                if (activating.current || (!undoToken && account.switchDisabled))
                    return;
                activating.current = true;
                setBusy(true);
                setActionNotice(null);
                setSwitchingId(account.id);
                pendingRouting.current?.abort();
                pendingRead.current?.abort();
                pendingRead.current = null;
                try {
                    const result = await requestSwitch(account, undoToken);
                    // The previous headline belongs to another account, even if the next read fails.
                    setAccountInfo((previous) => previous ? { ...previous, credit: null, creditCheckedAt: null, creditStale: false, creditIdentity: null, accountId: result.id, source: undefined,
                        pool: switchedPool(previous.pool, result),
                    } : previous);
                    creditsChanged(load);
                    await load();
                    setActionNotice(result);
                }
                catch (error) {
                    setActionNotice({ kind: 'error', text: t(undoToken ? 'pool.undoFailed' : 'pool.switchFailed').replace('{account}', account.label).replace('{error}', error.message) });
                }
                finally {
                    activating.current = false;
                    setBusy(false);
                    setSwitchingId(null);
                }
            }, [load]);
            if (selectedProvider === OFFICEACE_PROVIDER_ID)
                return h(OfficeComposerChip, { openSettings });
            const view = routingView(accountInfo?.pool, now, accountInfo?.pool?.routing, accountInfo);
            const { accounts } = view;
            const refreshFailed = accountInfo?.accountReadFailed || accountInfo?.poolReadFailed || accountInfo?.creditStale || accounts.some((account) => account.creditStale);
            if (canMigrateSelection) {
                return h('div', { className: 'dcad-migration' }, h('button', { type: 'button', className: 'dcad-chip-trigger', title: t('migration.hint'), disabled: migrationBusy, onClick: migrateSelection }, migrationBusy ? t('pool.switching') : t('migration.switch')), migrationError ? h('span', { className: 'dcad-migration-error', role: 'alert' }, migrationError) : null);
            }
            if (!accountInfo || accountInfo.composerChip === false)
                return null;
            if (!ownsSelection)
                return null;
            // With a 码道 model selected but no usable credential, saying nothing was
            // the worst option: the user picked this provider and the readout simply
            // is not there. Show the state and where to fix it instead.
            const local = accounts.length > 0 || view.enabled;
            const hasCredential = local || view.environment || accountInfo?.ok === true || accountInfo?.source || accountInfo?.account || accountInfo?.stage === 'gateway';
            if (!hasCredential)
                return h(SetupChip, { openSettings, title: accountInfo.error ?? t('chip.noCredentialHint') });
            // With local accounts and no environment override, chat binds a store
            // row directly. /account may have fallen back to the desktop client.
            const matchesPreferred = view.preferred && (!accountInfo.source || accountInfo.source === 'file')
                && accountInfo.accountId === view.preferred.id;
            // An incomplete pool must not fall back to the default account's balance
            // if /account succeeds but the roster cannot be refreshed.
            const reading = view.environment ? (accountInfo.source === 'env' || view.environmentFallback ? accountInfo : null)
                : local && !matchesPreferred ? view.preferred : accountInfo;
            const owner = view.environment ? view.environmentFallback || t('pool.environment')
                : !local && accountInfo.source === 'codearts' ? t('pool.localClient')
                    : accounts.length > 1 || accountInfo.source === 'codearts' ? view.preferred?.label : '';
            return h(CreditChip, {
                view, owner, reading, threshold, now, open, setOpen, openSettings, busy, switchingId, activateAccount,
                actionNotice, refresh, refreshFailed, loadingPool: !confirmedInfo && firstBalance,
                dataSource: t('chip.dataSource'),
                unreadLabel: view.enabled && !view.environment && view.memberCount > 0 && !view.preferred ? t('pool.noReady') : t('account.creditUnread'),
            });
        }
        function SetupChip({ openSettings, title, label = t('chip.noCredential') }) {
            return h('div', { className: 'dcad-chip' }, h('button', { type: 'button', className: 'dcad-chip-trigger', title, onClick: openSettings }, h('span', { 'aria-hidden': true, className: 'dcad-chip-mark' }, '◈'), h('span', null, label)));
        }
        function OfficeComposerChip({ openSettings }) {
            const [status, setStatus] = useState(null);
            const [reading, setReading] = useState(null);
            const [open, setOpen] = useState(false);
            const [busy, setBusy] = useState(false);
            const [switchingId, setSwitchingId] = useState(null);
            const [notice, setNotice] = useState(null);
            const [failed, setFailed] = useState(false);
            const pending = useRef(null);
            const switching = useRef(false);
            const threshold = useCreditThreshold(officeThreshold);
            const now = useAccountClock(open);
            const interval = pollInterval(status?.refreshIntervalMs);
            const load = useCallback(async (action = { type: 'poll' }) => {
                const background = action.type === 'poll' || action.type === 'open';
                const target = action.type === 'switch' ? action.account : null;
                if (switching.current || (background && pending.current))
                    return;
                pending.current?.abort();
                const controller = new AbortController();
                const { signal } = controller;
                pending.current = controller;
                switching.current = !!target;
                setBusy(action.type === 'refresh' || !!target);
                setSwitchingId(target?.id ?? null);
                if (!background)
                    setNotice(null);
                if (action.type === 'change')
                    setReading(null);
                const path = '/officeace/status?view=accounts';
                const readStatus = (share) => shareAccountRead(path, signal, share, request => getRoute(path, { signal: request.signal }));
                const apply = async (next, recovering = false) => {
                    if (signal.aborted)
                        return;
                    if (next?.ok === true && next.composerChip === false) {
                        setStatus(next);
                        setOpen(false);
                        setReading(null);
                        return;
                    }
                    if (!validOfficeAccounts(next))
                        throw new Error();
                    if (recovering)
                        setNotice({ kind: 'error', text: t('office.changed') });
                    setStatus(previous => ({ ...next, refreshIntervalMs: next.refreshIntervalMs ?? previous?.refreshIntervalMs }));
                    const active = next.accounts.find(row => row.id === next.activeId);
                    if (!active)
                        setOpen(false);
                    setReading(previous => active?.kind === 'native' && previous?.id === active.id ? previous : null);
                    // Opening a panel checks the local account list and recent request.
                    // Only a changed selection needs another upstream balance read.
                    if (!recovering && action.type === 'open' && next.activeId === action.activeId)
                        return;
                    setFailed(false);
                    if (!recovering && background)
                        setNotice(null);
                    if (active?.kind !== 'native')
                        return;
                    const id = active.id;
                    const result = await readOfficeBalance(id, signal, recovering || action.type !== 'refresh');
                    if (!signal.aborted)
                        setReading(keepCredit(null, { id, credit: officeBalance(result) }));
                };
                let activated = false;
                try {
                    if (target) {
                        const next = await postRoute('/officeace/accounts/activate', { id: target.id, updatedAt: target.updatedAt }, { signal });
                        if (signal.aborted)
                            return;
                        if (!validOfficeAccounts(next) || next.activeId !== target.id)
                            throw new Error();
                        activated = true;
                        // Once committed, a claim or another switch may invalidate the
                        // balance read below. Only the activation POST needs protection.
                        switching.current = false;
                        for (const switched of officeSwitchListeners)
                            switched();
                        officeChipsChanged(load);
                        setNotice({ kind: 'success', text: t('pool.switched').replace('{account}', () => target.label) });
                        await apply(next);
                    }
                    else {
                        await apply(await readStatus(background));
                    }
                }
                catch (error) {
                    if (signal.aborted)
                        return;
                    if (error?.status === 409) {
                        // Never replay a switch. A peer may have changed the active account.
                        setReading(null);
                        setNotice({ kind: 'error', text: t('office.reloadFailed') });
                        try {
                            await apply(await readStatus(false), true);
                            return;
                        }
                        catch {
                            if (signal.aborted)
                                return;
                        }
                    }
                    else if (target && !activated) {
                        setNotice({ kind: 'error', text: t('pool.switchFailed').replace('{account}', () => target.label).replace('{error}', t('office.failed')) });
                        return;
                    }
                    setReading(previous => staleCredits('/account', previous));
                    setFailed(true);
                }
                finally {
                    if (pending.current === controller) {
                        pending.current = null;
                        switching.current = false;
                        setBusy(false);
                        setSwitchingId(null);
                    }
                }
            }, []);
            useEffect(() => {
                officeChipListeners.add(load);
                void load();
                return () => {
                    officeChipListeners.delete(load);
                    pending.current?.abort();
                    pending.current = null;
                };
            }, [load]);
            useEffect(() => {
                const timer = setInterval(() => void load(), interval);
                return () => clearInterval(timer);
            }, [load, interval]);
            useEffect(() => {
                if (open)
                    void load({ type: 'open', activeId: status?.activeId });
            }, [open, load]);
            if (status?.composerChip === false || (!status && !failed))
                return null;
            if (!status?.activeId)
                return h(SetupChip, { openSettings, title: t(failed ? 'credit.unavailable' : 'office.noAccount'),
                    label: failed ? t('chip.unavailable') : t('chip.noCredential') });
            const accounts = officeAccountRows(status, reading).map(account => {
                const balanceNote = account.kind === 'gateway' ? t('chip.gatewayCredits')
                    : account.kind === 'host' ? t(status.hostAvailable ? 'chip.hostCredits' : 'office.hostMissing')
                        : !account.active ? t('chip.afterSwitch') : null;
                return { ...account, balanceNote, unavailable: account.kind === 'host' && !status.hostAvailable || account.active && failed };
            });
            const active = accounts[0];
            return h(CreditChip, {
                view: { office: true, accounts, lastRequest: status.lastRequest }, reading: active, owner: active.label,
                threshold, now, open, setOpen, openSettings, busy, switchingId, actionNotice: notice,
                activateAccount: account => { if (!account.switchDisabled)
                    return load({ type: 'switch', account }); },
                refresh: () => load({ type: 'refresh' }), refreshFailed: failed,
                dataSource: t(active.kind === 'native' ? 'chip.officeSource' : active.kind === 'gateway' ? 'office.gatewayScope' : 'office.managed'),
                unreadLabel: active.balanceNote || t(failed ? 'chip.unavailable' : 'chip.loading'),
            });
        }
        function CreditChip({ view, owner, reading, threshold, now, open, setOpen, openSettings, busy, switchingId, activateAccount, actionNotice, refresh, refreshFailed, loadingPool, dataSource, unreadLabel }) {
            const container = useRef(null);
            const panel = useRef(null);
            const [panelOffset, setPanelOffset] = useState(0);
            // Keep the right-aligned panel inside the viewport when the composer
            // wraps its controls or the trigger sits near the left edge.
            useEffect(() => {
                if (!open)
                    return undefined;
                const reposition = () => {
                    const anchor = container.current?.getBoundingClientRect?.();
                    const bounds = panel.current?.getBoundingClientRect?.();
                    if (!anchor || !bounds)
                        return;
                    const preferredLeft = anchor.right - bounds.width;
                    const left = Math.max(16, Math.min(preferredLeft, window.innerWidth - bounds.width - 16));
                    setPanelOffset(left - preferredLeft);
                };
                reposition();
                window.addEventListener?.('resize', reposition);
                return () => window.removeEventListener?.('resize', reposition);
            }, [open]);
            // Closing on an outside click keeps the panel from being modal: it is a
            // reading, not a task.
            useEffect(() => {
                if (!open)
                    return undefined;
                const onDown = (event) => {
                    if (container.current && !container.current.contains(event.target))
                        setOpen(false);
                };
                const onKey = (event) => {
                    if (event.key === 'Escape')
                        setOpen(false);
                };
                document.addEventListener('mousedown', onDown);
                document.addEventListener('keydown', onKey);
                return () => {
                    document.removeEventListener('mousedown', onDown);
                    document.removeEventListener('keydown', onKey);
                };
            }, [open]);
            const { accounts } = view;
            const refreshing = busy && switchingId === null;
            const panelTitle = t(view.office ? 'chip.officeTitle' : 'chip.panelTitle');
            const refreshHint = t(view.office ? 'chip.officeRefresh' : 'chip.refreshHint');
            const label = reading?.credit
                ? `${t(reading.creditStale ? 'chip.lastCredits' : 'chip.credits')} ${formatCredits(reading.credit.remain)}`
                : unreadLabel;
            const low = isLowCredit(reading, threshold);
            const creditReadings = (accounts.length ? accounts : [reading])
                .filter((account) => account?.credit && Number.isFinite(account.creditCheckedAt) && account.creditCheckedAt > 0);
            const updatedAt = creditReadings.length
                ? Math.min(...creditReadings.map((account) => account.creditCheckedAt))
                : null;
            return h('div', { ref: container, className: 'dcad-chip' }, h('button', {
                type: 'button',
                title: reading?.creditStale ? t('credit.refreshFailed') : low ? t('credit.low') : panelTitle,
                'aria-haspopup': 'dialog',
                'aria-expanded': open,
                onClick: () => setOpen((value) => !value),
                // Borderless at rest (see .dcad-chip-trigger): this row is a strip of
                // compact controls, and a boxed pill among them reads as a form
                // field. Hover and focus come from the stylesheet, which inline
                // styles cannot express.
                className: `dcad-chip-trigger${open ? ' dcad-chip-trigger-on' : ''}`,
            }, h('span', { 'aria-hidden': true, className: 'dcad-chip-mark' }, '◈'), owner ? h('span', { className: 'dcad-chip-owner', title: owner }, owner) : null, h('span', { className: low ? 'dcad-chip-low' : undefined }, label)), open
                ? h('div', {
                    role: 'dialog',
                    'aria-label': panelTitle,
                    className: 'dcad-pop',
                    ref: panel,
                    style: panelOffset ? { transform: `translateX(${panelOffset}px)` } : undefined,
                }, h('div', { className: 'dcad-pop-head' }, h('h2', { className: 'dcad-pop-title' }, panelTitle), h('div', { className: 'dcad-pop-actions' }, h('button', {
                    type: 'button',
                    className: 'dcad-pop-refresh',
                    disabled: busy,
                    title: refreshHint,
                    'aria-label': refreshHint,
                    onClick: refresh,
                }, h('svg', {
                    className: `dcad-pop-refresh-icon${refreshing ? ' dcad-pop-refresh-icon-spin' : ''}`,
                    viewBox: '0 0 16 16',
                    width: 16,
                    height: 16,
                    fill: 'none',
                    'aria-hidden': 'true',
                    focusable: 'false',
                }, h('path', {
                    d: 'M13.3 8a5.3 5.3 0 1 1-1.55-3.75',
                    stroke: 'currentColor',
                    strokeWidth: 1.5,
                    strokeLinecap: 'round',
                }), h('path', {
                    d: 'M13.3 2.2v3.1h-3.1',
                    stroke: 'currentColor',
                    strokeWidth: 1.5,
                    strokeLinecap: 'round',
                    strokeLinejoin: 'round',
                })), refreshFailed ? t('common.retry') : t('chip.refresh')), h('button', {
                    type: 'button',
                    className: 'dcad-pop-settings',
                    onClick: () => {
                        openSettings();
                        setOpen(false);
                    },
                }, h('svg', { className: 'dcad-pop-settings-icon', viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'm9.5 3-.6 2.2-2 .9-2-.6-2.4 4.1 1.5 1.6v2l-1.5 1.6 2.4 4.1 2-.6 2 .9.6 2.2h5l.6-2.2 2-.9 2 .6 2.4-4.1-1.5-1.6v-2l1.5-1.6-2.4-4.1-2 .6-2-.9-.6-2.2h-5Z' }), h('circle', { cx: 12, cy: 12.2, r: 3 })), t('chip.settings')))), h(RoutingSummary, { view, now, compact: true }), loadingPool ? h('p', { className: 'dcad-pop-empty', role: 'status' }, t('pool.title'), ' · ', t('common.loading')) : null, h(SwitchNotice, { notice: actionNotice, view, busy, onActivate: activateAccount }), refreshFailed ? h('p', { className: 'dcad-pop-notice', role: 'status' }, reading?.credit || accounts.some((account) => account.credit) ? t('credit.refreshFailed') : t('credit.unavailable')) : null, accounts.length === 0 ? h(CreditStatus, { account: reading, now }) : null, accounts.length && view.environment ? h('p', { className: 'dcad-pop-empty' }, owner, ' · ', label) : null, low && (!accounts.length || view.environment) ? h('p', { className: 'dcad-pop-notice', role: 'status' }, t('credit.low')) : null, accounts.length === 0
                    ? h('p', { className: 'dcad-pop-empty' }, reading?.credit ? formatBalance(reading.credit) : t('account.creditUnread'))
                    : h('table', { className: 'dcad-pop-table' }, h('thead', null, h('tr', null, h('th', { scope: 'col' }, t('pool.colAccount')), h('th', { scope: 'col', className: 'dcad-pop-num' }, t('pool.colCredits')))), h('tbody', null, ...accounts.map((account) => h('tr', {
                        key: account.id,
                        // The serving row: bold name, and its switch is
                        // disabled, so it never takes the hover fill either.
                        className: account.active ? 'dcad-pop-row-current' : undefined,
                    }, h('td', null, h('button', {
                        type: 'button',
                        className: 'dcad-pop-switch',
                        disabled: busy || account.switchDisabled,
                        'aria-busy': switchingId === account.id,
                        title: view.environment ? (view.environmentFallback ? t('pool.environmentFallback').replace('{account}', view.environmentFallback) : t('pool.autoEnvironment')) : account.switchLabel,
                        'aria-label': account.switchLabel,
                        onClick: () => void activateAccount(account),
                    }, h('span', {
                        className: `dcad-pop-dot${dotTone(account)}`,
                        'aria-hidden': 'true',
                    }), h('span', { className: 'dcad-pop-who' }, h('span', { className: 'dcad-pop-name', title: account.label }, account.label), switchingId === account.id || account.role || account.error || (account.health?.state && account.health.state !== 'available')
                        ? h('span', { className: 'dcad-pop-mark' }, switchingId === account.id ? h('span', { role: 'status' }, t('pool.switching')) : null, account.role ? h('span', { className: account.active ? 'dcad-pop-mark-current' : undefined }, t(account.role), account.needsJoin ? ' · ' + t('pool.joinActivate') : '') : null, account.error || (account.health?.state && account.health.state !== 'available')
                            ? h('span', { className: 'dcad-pop-mark-reason', title: account.error || undefined }, t(`health.${account.health?.state && account.health.state !== 'available' ? account.health.state : 'unknown'}`))
                            : null)
                        : null))), h('td', { className: 'dcad-pop-num' }, account.balanceNote ? h('span', { className: 'dcad-pop-balance-note' }, account.balanceNote)
                        : h('span', { className: 'dcad-pop-balance' }, account.credit ? formatCredits(account.credit.remain) : '—'), isLowCredit(account, threshold) ? h('span', { className: 'dcad-pop-soon' }, t('credit.low')) : null, h(CreditStatus, { account, now }), !account.creditStale && account.credit?.expiring > 0
                        ? h('span', { className: 'dcad-pop-soon' }, t('pool.expiring').replace('{amount}', Number(account.credit.expiring).toLocaleString()))
                        : null))))), h('p', { className: 'dcad-pop-meta' }, h('span', null, dataSource), updatedAt ? h('time', {
                    dateTime: new Date(updatedAt).toISOString(),
                    title: `${t('credit.updated')} ${formatTime(updatedAt)}`,
                }, t('chip.updatedAt').replace('{time}', new Date(updatedAt).toLocaleString(isChinese() ? 'zh-CN' : 'en-GB', {
                    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
                }))) : null))
                : null);
        }
        // ── registration ───────────────────────────────────────────────────────
        const name = 'dsh-codearts-dock-client';
        const inject = ['slots'];
        /**
         * Register the client surfaces.
         *
         * Every registration is installed through `ctx.slots.inject`, so the Host
         * disposes it when the owning declaration collapses, and re-installs it
         * when the declaration returns.
         *
         * The stylesheet is mounted FIRST, as a tagged <style> element.
         *
         * NOT through a `styles.insert(css)` builtin: that symbol belongs to the
         * dynamic client-runner lane, which evaluates a definition with
         * `new Function('React','console','styles',…)`. This file is a Module
         * Loader bundle — `window.__ModuleLoader__.load({ factory(require) })` —
         * and no such binding exists here. A `typeof styles` guard would have made
         * that mistake silent: markup would render with class names that no rule
         * matches, giving unstyled buttons and a popover in normal flow.
         *
         * The tag is claimed by data attributes and re-written in place rather than
         * appended twice, so a hot reload refreshes the rules instead of stacking
         * copies of them.
         */
        function apply(ctx) {
            if (typeof document !== 'undefined') {
                ctx.effect(() => {
                    const cssId = 'dsh-codearts-dock/client.css';
                    const selector = `style[data-plugin-css="${cssId}"]`;
                    const existing = document.querySelector(selector);
                    if (existing !== null) {
                        existing.textContent = CSS;
                    }
                    else {
                        const tag = document.createElement('style');
                        tag.dataset.plugin = 'dsh-codearts-dock';
                        tag.dataset.pluginCss = cssId;
                        tag.textContent = CSS;
                        document.head.appendChild(tag);
                    }
                    return () => {
                        const owned = document.querySelector(selector);
                        if (owned !== null)
                            owned.remove();
                    };
                }, 'dsh-codearts-dock: stylesheet');
            }
            // The installed Host stores registration options under StoredEntry.options.
            // Probe the ledger on demand so missing slots or unloaded plugins are safe.
            const hasProviderSection = () => {
                try {
                    const sections = ctx.slots.entriesOfSlot?.('settings.section') ?? ctx.slots.entries?.('settings.section');
                    return sections?.some(entry => (entry?.options?.id ?? entry?.id) === 'officeace') === true;
                }
                catch {
                    return false;
                }
            };
            const softGet = (name) => (typeof ctx.get === 'function' ? ctx.get(name) : undefined);
            const subscribeModels = (target, reload) => {
                try {
                    return softGet('remote')?.$on?.('llm/models-updated', (provider) => {
                        if (provider === target)
                            reload();
                    });
                }
                catch {
                    // The initial read and navigation also work without pushed updates.
                    return undefined;
                }
            };
            // Observe only the Plugins panel's existing checks. Never initiate registry
            // lookups from settings. Older hosts may not expose this optional store.
            function pluginManagerStore() {
                try {
                    const panels = ctx.slots.entriesOfSlot?.('main') ?? ctx.slots.entries?.('main');
                    const panel = panels?.find(entry => entry?.options?.key === 'plugins' && entry.module === '@deepseek-ai/dsh-client-ui-plugin-manager');
                    return panel?.inject?.()?.hooks?.pluginManager;
                }
                catch {
                    return undefined;
                }
            }
            function UpdateNotice({ close }) {
                const name = 'dsh-codearts-dock';
                const [store, setStore] = useState(pluginManagerStore);
                useEffect(() => {
                    try {
                        return ctx.slots.subscribe?.('main', () => setStore(pluginManagerStore()));
                    }
                    catch { /* No live panel changes. */ }
                }, []);
                const subscribe = useCallback(listener => {
                    try {
                        return store?.subscribe?.(listener) ?? (() => { });
                    }
                    catch {
                        return () => { };
                    }
                }, [store]);
                const version = useSyncExternalStore(subscribe, () => {
                    try {
                        return availableUpdate(store?.getSnapshot()?.versions?.[name]);
                    }
                    catch {
                        return '';
                    }
                });
                if (!version)
                    return null;
                const props = { className: 'dcad-brand-update', title: `v${version}` };
                let manager;
                try {
                    manager = ctx.get?.('pluginNavigation');
                }
                catch { /* A read-only shell can still show the notice. */ }
                if (typeof manager?.openBundle !== 'function')
                    return h('span', props, t('brand.update'));
                return h('button', { ...props, type: 'button', onClick: () => {
                        manager.openBundle(name);
                        close?.();
                    } }, t('brand.update'));
            }
            // The page and its glyph come from ONE callback: the section's
            // declaration is what makes the glyph addressable, and registering both
            // here means neither can outlive the other. The glyph is decoration — a
            // host that declares the section but not its icon seat must still get the
            // page — so its failure is logged, not thrown.
            ctx.slots.inject('settings.section', () => {
                const disposers = [
                    ctx.slots.register({
                        name: 'settings.section',
                        id: 'dsh-codearts-dock',
                        order: 36,
                        label: () => t('nav.label'),
                    }, props => h(SettingsPage, { ...props, hasProviderSection, subscribeModels, updateNotice: h(UpdateNotice, { close: props.close }) })),
                ];
                try {
                    const iconInject = ctx.slots.inject('settings.section.icon', () => {
                        const dispose = ctx.slots.register({ name: 'settings.section.icon', id: 'dsh-codearts-dock' }, NavIcon);
                        disposers.push(dispose);
                        return dispose;
                    });
                    if (typeof iconInject === 'function')
                        disposers.push(iconInject);
                }
                catch (error) {
                    console.error('[dsh-codearts-dock] settings nav icon failed to register (page unaffected):', error);
                }
                return () => {
                    for (const dispose of disposers) {
                        try {
                            dispose();
                        }
                        catch {
                            // Already disposed by the slot service.
                        }
                    }
                };
            });
            // Where the panel's 「设置」 button goes: this plugin's own section INSIDE
            // the settings dialog.
            //
            // The old route called `pluginNavigation.openBundle(...)`, which asks the
            // Plugins page to select a bundle — it lands on that bundle's page, not on
            // this plugin's section, and it only works while that page's own service
            // exists. The supported route is the settings shell's store seat: read the
            // `settings.section` entry's store, create its handle, and ask it to open
            // the section by id. Everything here is soft-probed and wrapped, because it
            // is another bundle's service on a composed profile.
            /**
             * The shipped slot whose STORE SEAT is the settings shell's state handle.
             *
             * Verified against the shipped client, not assumed: ui-settings-general
             * registers `{ name: 'sidebar.settings', store: shellStore, ... }`, and that
             * store's actions are `{ open, close, select, openSection }`. NOT
             * `settings.section` — that slot lists the PAGES and carries no store.
             *
             * `openSection` is otherwise handed only to onboarding steps and section
             * owner props (`close`), so reading a seat the shell published is the
             * supported way in rather than registering a fake first-run step.
             */
            const SETTINGS_SLOT = 'sidebar.settings';
            /**
             * The panel container. `data-shortcut-modal="settings"` is the shell's OWN
             * attribute — its shortcut router keys off it — so it is far more stable
             * than any class name, which is a CSS-module hash.
             */
            const SETTINGS_PANEL_SELECTOR = '[data-shortcut-modal="settings"]';
            /** The sidebar's settings trigger: dialog semantics plus an expanded state. */
            const TRIGGER_SELECTOR = 'button[aria-haspopup="dialog"][aria-expanded]';
            /**
             * Budget for "panel mounted + nav row rendered". The panel mounts
             * synchronously on the click, but the nav rows' labels wait for a locale
             * snapshot, so a same-frame query is often one tick too early.
             */
            const RETRY_DELAYS_MS = [0, 60, 70, 80, 90];
            const schedule = (run, ms) => {
                try {
                    window.setTimeout(run, ms);
                }
                catch {
                    run();
                }
            };
            /**
             * Route 1: the shell's own store seat — one call, exact, no timing.
             *
             * @returns 'opened' when the dialog is on the right section, 'shell' when
             *   the dialog opened but without preselection (route 2 can still click the
             *   row), and undefined when the seat is absent or unusable.
             */
            const openThroughStoreSeat = (get, sectionId) => {
                let slots;
                try {
                    slots = get('slots');
                }
                catch {
                    return undefined;
                }
                if (slots === undefined || typeof slots.entries !== 'function')
                    return undefined;
                let seat;
                try {
                    // A plain ledger read, but it is another bundle's service: a composed
                    // profile can replace `slots` with something that throws here.
                    seat = slots.entries(SETTINGS_SLOT)[0]?.store;
                }
                catch {
                    return undefined;
                }
                if (seat === null || typeof seat !== 'object')
                    return undefined;
                if (typeof seat.create !== 'function')
                    return undefined;
                try {
                    // The shell pins `create()` to its ONE live instance. A bare handle
                    // would mint a private copy per call, and `openSection` on that copy
                    // would move a dialog nobody renders.
                    const instance = seat.create();
                    const openSection = instance?.actions?.openSection;
                    if (typeof openSection === 'function') {
                        openSection(sectionId);
                        return 'opened';
                    }
                    // A shell whose store predates `openSection`. Pressing still opens the
                    // dialog, so hand back 'shell' and let route 2 click the nav row.
                    const open = instance?.actions?.open;
                    if (typeof open === 'function') {
                        open();
                        return 'shell';
                    }
                }
                catch {
                    // `create()` or a baked action threw. Nothing left here.
                }
                return undefined;
            };
            /** Find the nav-row button whose label is this plugin's. */
            const findSectionRow = (scope, label) => {
                const want = String(label ?? '').trim();
                if (want === '')
                    return undefined;
                return Array.from(scope.querySelectorAll('button')).find((button) => (button.textContent ?? '').trim() === want);
            };
            /**
             * Route 2: drive the chrome — click the trigger, then this plugin's nav row.
             * Kept for a shell whose store predates the seat: deleting it would trade a
             * working route for nothing on those hosts.
             */
            const openThroughChrome = () => {
                try {
                    // The panel may ALREADY be open (the user was on another section).
                    // Clicking the trigger then would CLOSE it — the jump would turn into a
                    // disappearing act — so only drive the trigger when it is absent.
                    if (document.querySelector(SETTINGS_PANEL_SELECTOR) === null) {
                        const triggers = Array.from(document.querySelectorAll(TRIGGER_SELECTOR));
                        const collapsed = triggers.find((button) => button.getAttribute('aria-expanded') !== 'true');
                        // No trigger at all: this host has no settings panel to open. Do not
                        // guess — report that nothing was driven.
                        if (collapsed === undefined)
                            return false;
                        collapsed.click();
                    }
                    let clicked = false;
                    for (const delay of RETRY_DELAYS_MS) {
                        schedule(() => {
                            if (clicked)
                                return;
                            try {
                                const scope = document.querySelector(SETTINGS_PANEL_SELECTOR) ?? document;
                                const row = findSectionRow(scope, t('nav.label'));
                                if (row !== undefined) {
                                    clicked = true;
                                    row.click();
                                }
                            }
                            catch {
                                // Shell shaped differently: this attempt is done, the next runs.
                            }
                        }, delay);
                    }
                    return true;
                }
                catch {
                    return false;
                }
            };
            /**
             * Open Settings on this plugin's section.
             *
             * Two routes, best first. Every step is wrapped: this runs from a RENDER
             * path (a click handler in the composer panel), so a throw here would take
             * out the whole readout rather than one button. A shell of a different shape
             * degrades to a silent no-op.
             *
             * Probed PER PRESS rather than captured during apply: the seat belongs to
             * another bundle whose apply order is not ours to assume, and a captured
             * `undefined` would leave the button dead for the whole session.
             */
            const openSettings = () => {
                let seatResult;
                try {
                    seatResult = openThroughStoreSeat(softGet, 'dsh-codearts-dock');
                }
                catch {
                    seatResult = undefined;
                }
                if (seatResult === 'opened')
                    return;
                try {
                    openThroughChrome();
                }
                catch {
                    // A navigation failure must not break the composer row.
                }
            };
            // This keyed slot is owned by the native Models section. Its dispatch
            // key is the settings namespace, not the provider route. Older shells
            // can omit the declaration without affecting Dock's own section.
            const manageModels = (provider) => {
                requestSettings(provider, 'models');
                openSettings();
            };
            ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({ name: 'settings.models.provider-card', key: 'dsh-codearts-dock' }, ({ provider }) => {
                if (!provider || provider.active === false)
                    return null;
                const id = provider.provider;
                if (id !== OFFICEACE_PROVIDER_ID && id !== PROVIDER_ID)
                    return null;
                return h(ProviderModelSummary, { key: id, provider: id, subscribe: subscribeModels, onManage: () => manageModels(id) });
            }));
            // Follow the model service's lifecycle so a cached slot injection cannot
            // permanently miss a directory that starts after this plugin.
            ctx.inject(['modelDirectories'], (scope) => scope.slots.inject('conversation.input.right', () => scope.slots.register({
                name: 'conversation.input.right',
                id: 'dsh-codearts-dock-chip',
                order: 6,
                inject: (sessionId) => {
                    const directory = scope.modelDirectories.directoryFor(sessionId);
                    return {
                        openSettings,
                        modelDirectory: directory.store,
                        selectModel: typeof directory.select === 'function' ? (selection) => directory.select(selection) : undefined,
                    };
                },
            }, ComposerChip)));
        }
        exports.name = name;
        exports.inject = inject;
        exports.apply = apply;
        exports.STRINGS = STRINGS;
        // The credit-notification pair, exported so a test can assert the semantics
        // the two slots rely on without depending on how a host mounts them.
        exports.__credits = { onCreditsChanged, creditsChanged };
        exports.__modelPromoLabel = ModelPromoLabel;
        return module.exports;
    },
});
